const STATE_PATH = "state/state.json";
const USERS_PATH = "state/users.json";
const CLIPS_PREFIX = "clips";
const MAX_VIDEO_BYTES = 50 * 1024 * 1024; // 50 MB por clip (ajusta si quieres proteger más el egress)
const SESSION_TTL_MS = 1000 * 60 * 60 * 24 * 14;

const DEFAULT_SETTINGS = {
  maxQueue: 40,
  cooldownSeconds: 30,
  allowedExtensions: [".mp4", ".webm", ".mov"],
  maxVideoBytes: MAX_VIDEO_BYTES,
  autoDeleteOnSeen: true,
};

function json(data, status = 200, extraHeaders = {}) {
  return new Response(JSON.stringify(data), {
    status,
    headers: {
      "Content-Type": "application/json; charset=utf-8",
      "Cache-Control": "no-store",
      ...extraHeaders,
    },
  });
}

function getConfig(env) {
  const url = String(env.SUPABASE_URL || "").replace(/\/+$/, "");
  const key = String(env.SUPABASE_SERVICE_ROLE_KEY || env.SUPABASE_ANON_KEY || "");
  const bucket = String(env.SUPABASE_BUCKET || "reaccion17-videos");
  if (!url || !key || !bucket) {
    throw new Error("Faltan SUPABASE_URL, SUPABASE_SERVICE_ROLE_KEY o SUPABASE_BUCKET en Cloudflare Pages.");
  }
  return { url, key, bucket };
}

function encodeStoragePath(objectPath) {
  return String(objectPath)
    .split("/")
    .filter(Boolean)
    .map(encodeURIComponent)
    .join("/");
}

function storageHeaders(cfg, extra = {}) {
  return {
    Authorization: `Bearer ${cfg.key}`,
    apikey: cfg.key,
    ...extra,
  };
}

async function sbGetObject(cfg, objectPath, extraHeaders = {}) {
  const endpoint = `${cfg.url}/storage/v1/object/${encodeURIComponent(cfg.bucket)}/${encodeStoragePath(objectPath)}`;
  return fetch(endpoint, {
    method: "GET",
    headers: storageHeaders(cfg, extraHeaders),
  });
}

async function sbPutObject(cfg, objectPath, body, contentType = "application/octet-stream", upsert = true) {
  const endpoint = `${cfg.url}/storage/v1/object/${encodeURIComponent(cfg.bucket)}/${encodeStoragePath(objectPath)}`;
  const res = await fetch(endpoint, {
    method: "POST",
    headers: storageHeaders(cfg, {
      "Content-Type": contentType,
      "x-upsert": upsert ? "true" : "false",
    }),
    body,
  });
  if (!res.ok) {
    const text = await res.text().catch(() => "");
    throw new Error(`Supabase Storage upload falló (${res.status}): ${text}`);
  }
}

async function sbDeleteObject(cfg, objectPath) {
  if (!objectPath) return;
  const endpoint = `${cfg.url}/storage/v1/object/${encodeURIComponent(cfg.bucket)}/${encodeStoragePath(objectPath)}`;
  const res = await fetch(endpoint, {
    method: "DELETE",
    headers: storageHeaders(cfg),
  });
  if (!res.ok && res.status !== 404) {
    const text = await res.text().catch(() => "");
    throw new Error(`Supabase Storage delete falló (${res.status}): ${text}`);
  }
}

async function readJsonState(cfg, path, fallback) {
  const res = await sbGetObject(cfg, path);
  if (res.status === 404 || res.status === 400) {
    return structuredClone(fallback);
  }
  if (!res.ok) {
    throw new Error(`Error leyendo ${path} en Supabase (${res.status})`);
  }
  try {
    return await res.json();
  } catch {
    return structuredClone(fallback);
  }
}

async function writeJsonState(cfg, path, data) {
  const payload = JSON.stringify(data, null, 2);
  await sbPutObject(cfg, path, payload, "application/json; charset=utf-8", true);
}

function getRankInfo(points) {
  const p = Number(points) || 0;
  if (p >= 600) return { name: "Estrellato", division: null, points: p, key: "estrellato" };
  if (p >= 450) {
    const rem = p - 450;
    const div = rem >= 100 ? "III" : rem >= 50 ? "II" : "I";
    return { name: "Clip Maestro", division: div, points: p, key: "clip_maestro" };
  }
  if (p >= 380) return { name: "Veterano", division: null, points: p, key: "veterano" };
  if (p >= 300) return { name: "Diamante", division: null, points: p, key: "diamante" };
  if (p >= 220) return { name: "Platino", division: null, points: p, key: "platino" };
  if (p >= 150) return { name: "Oro", division: null, points: p, key: "oro" };
  if (p >= 90) return { name: "Plata", division: null, points: p, key: "plata" };
  if (p >= 40) return { name: "Bronce", division: null, points: p, key: "bronce" };
  return { name: "Casualin", division: null, points: p, key: "casualin" };
}

function normalizeUserKey(name) {
  return String(name || "").trim().toLowerCase();
}

function toHex(bytes) {
  return [...bytes].map((b) => b.toString(16).padStart(2, "0")).join("");
}

function randomHex(len = 16) {
  const arr = new Uint8Array(len);
  crypto.getRandomValues(arr);
  return toHex(arr);
}

async function hashPasswordCF(password, saltHex = null) {
  const salt = saltHex || randomHex(16);
  const enc = new TextEncoder();
  const keyMaterial = await crypto.subtle.importKey(
    "raw",
    enc.encode(password),
    "PBKDF2",
    false,
    ["deriveBits"]
  );
  const bits = await crypto.subtle.deriveBits(
    {
      name: "PBKDF2",
      salt: enc.encode(salt),
      iterations: 100000,
      hash: "SHA-256",
    },
    keyMaterial,
    256
  );
  return `cf:${salt}:${toHex(new Uint8Array(bits))}`;
}

async function verifyPasswordCF(password, storedHash) {
  if (!storedHash || !storedHash.startsWith("cf:")) return false;
  const parts = storedHash.split(":");
  if (parts.length !== 3) return false;
  const [, salt, expectedHex] = parts;
  const computed = await hashPasswordCF(password, salt);
  const computedHex = computed.split(":")[2];
  if (computedHex.length !== expectedHex.length) return false;
  let diff = 0;
  for (let i = 0; i < computedHex.length; i++) {
    diff |= computedHex.charCodeAt(i) ^ expectedHex.charCodeAt(i);
  }
  return diff === 0;
}

function getBearerToken(request) {
  const auth = request.headers.get("Authorization") || "";
  if (auth.startsWith("Bearer ")) return auth.slice(7).trim();
  return "";
}

function isStreamerKeyValid(request, env) {
  const expected = String(env.STREAMER_KEY || "").trim();
  if (!expected) return false;
  const headerKey = (request.headers.get("x-streamer-key") || "").trim();
  const token = getBearerToken(request);
  return headerKey === expected || token === expected;
}

function sanitizeExtension(filename = "") {
  const lower = String(filename).toLowerCase();
  const match = lower.match(/\.(mp4|webm|mov)$/);
  return match ? `.${match[1]}` : ".mp4";
}

function guessContentType(ext) {
  if (ext === ".webm") return "video/webm";
  if (ext === ".mov") return "video/quicktime";
  return "video/mp4";
}

function ensureUserRecord(usersDoc, username) {
  const key = normalizeUserKey(username);
  if (!usersDoc.users[key]) {
    usersDoc.users[key] = {
      username: String(username).trim(),
      passwordHash: null,
      points: 0,
      clipsSubmitted: 0,
      clipsRated: 0,
      createdAt: new Date().toISOString(),
    };
  }
  return usersDoc.users[key];
}

function cleanExpiredSessions(usersDoc) {
  const now = Date.now();
  const sessions = usersDoc.sessions || {};
  for (const [token, sess] of Object.entries(sessions)) {
    if (!sess || !sess.expiresAt || sess.expiresAt < now) {
      delete sessions[token];
    }
  }
  usersDoc.sessions = sessions;
}

async function handleApi(request, env, subPath) {
  const cfg = getConfig(env);
  const method = request.method.toUpperCase();
  const parts = subPath.split("/").filter(Boolean);

  // GET /api/health
  if (method === "GET" && parts.length === 1 && parts[0] === "health") {
    return json({ ok: true, storage: "supabase", bucket: cfg.bucket });
  }

  // AUTH
  if (parts[0] === "auth") {
    const usersDoc = await readJsonState(cfg, USERS_PATH, { users: {}, sessions: {} });
    cleanExpiredSessions(usersDoc);

    if (method === "POST" && parts[1] === "register") {
      const body = await request.json().catch(() => ({}));
      const username = String(body.username || "").trim();
      const password = String(body.password || "");
      if (username.length < 2 || username.length > 24) {
        return json({ error: "El usuario debe tener entre 2 y 24 caracteres." }, 400);
      }
      if (password.length < 4) {
        return json({ error: "La contraseña debe tener al menos 4 caracteres." }, 400);
      }

      const key = normalizeUserKey(username);
      const existing = usersDoc.users[key];
      if (existing && existing.passwordHash) {
        return json({ error: "Ese usuario ya está registrado." }, 409);
      }

      const record = ensureUserRecord(usersDoc, username);
      record.username = username;
      record.passwordHash = await hashPasswordCF(password);

      const token = randomHex(24);
      usersDoc.sessions[token] = {
        key,
        expiresAt: Date.now() + SESSION_TTL_MS,
      };
      await writeJsonState(cfg, USERS_PATH, usersDoc);

      return json({
        token,
        user: {
          username: record.username,
          points: record.points,
          rank: getRankInfo(record.points),
        },
      });
    }

    if (method === "POST" && parts[1] === "login") {
      const body = await request.json().catch(() => ({}));
      const username = String(body.username || "").trim();
      const password = String(body.password || "");
      const key = normalizeUserKey(username);
      const record = usersDoc.users[key];

      if (!record || !record.passwordHash) {
        return json({ error: "Usuario no encontrado o sin contraseña nueva. Regístrate de nuevo." }, 401);
      }
      const ok = await verifyPasswordCF(password, record.passwordHash);
      if (!ok) {
        return json({ error: "Contraseña incorrecta." }, 401);
      }

      const token = randomHex(24);
      usersDoc.sessions[token] = {
        key,
        expiresAt: Date.now() + SESSION_TTL_MS,
      };
      await writeJsonState(cfg, USERS_PATH, usersDoc);

      return json({
        token,
        user: {
          username: record.username,
          points: record.points,
          rank: getRankInfo(record.points),
        },
      });
    }

    if (method === "GET" && parts[1] === "me") {
      const token = getBearerToken(request);
      const sess = usersDoc.sessions?.[token];
      if (!sess || sess.expiresAt < Date.now()) {
        return json({ error: "Sesión no válida." }, 401);
      }
      const record = usersDoc.users[sess.key];
      if (!record) return json({ error: "Usuario no encontrado." }, 404);
      return json({
        user: {
          username: record.username,
          points: record.points,
          rank: getRankInfo(record.points),
        },
      });
    }
  }

  // SETTINGS
  if (parts[0] === "settings") {
    const state = await readJsonState(cfg, STATE_PATH, {
      settings: DEFAULT_SETTINGS,
      queue: [],
      history: [],
    });
    const settings = { ...DEFAULT_SETTINGS, ...(state.settings || {}) };

    if (method === "GET") {
      return json({ settings });
    }
    if (method === "PUT" || method === "PATCH") {
      if (!isStreamerKeyValid(request, env)) {
        return json({ error: "No autorizado." }, 401);
      }
      const body = await request.json().catch(() => ({}));
      state.settings = {
        ...settings,
        maxQueue: Math.max(1, Math.min(200, Number(body.maxQueue ?? settings.maxQueue))),
        cooldownSeconds: Math.max(0, Math.min(3600, Number(body.cooldownSeconds ?? settings.cooldownSeconds))),
        maxVideoBytes: Math.max(
          1 * 1024 * 1024,
          Math.min(100 * 1024 * 1024, Number(body.maxVideoBytes ?? settings.maxVideoBytes))
        ),
        autoDeleteOnSeen: body.autoDeleteOnSeen !== undefined ? Boolean(body.autoDeleteOnSeen) : true,
      };
      await writeJsonState(cfg, STATE_PATH, state);
      return json({ settings: state.settings });
    }
  }

  // LEADERBOARD
  if (parts[0] === "leaderboard" && method === "GET") {
    const usersDoc = await readJsonState(cfg, USERS_PATH, { users: {}, sessions: {} });
    const list = Object.values(usersDoc.users || {})
      .map((u) => ({
        username: u.username,
        points: Number(u.points) || 0,
        clipsSubmitted: Number(u.clipsSubmitted) || 0,
        clipsRated: Number(u.clipsRated) || 0,
        rank: getRankInfo(u.points),
      }))
      .sort((a, b) => b.points - a.points);
    return json({ leaderboard: list });
  }

  // QUEUE
  if (parts[0] === "queue") {
    const state = await readJsonState(cfg, STATE_PATH, {
      settings: DEFAULT_SETTINGS,
      queue: [],
      history: [],
    });
    state.settings = { ...DEFAULT_SETTINGS, ...(state.settings || {}) };
    state.queue = Array.isArray(state.queue) ? state.queue : [];
    state.history = Array.isArray(state.history) ? state.history : [];

    // GET /api/queue
    if (method === "GET" && parts.length === 1) {
      const urlObj = new URL(request.url);
      const authorFilter = normalizeUserKey(urlObj.searchParams.get("author") || "");
      const items = authorFilter
        ? state.queue.filter((c) => normalizeUserKey(c.author) === authorFilter)
        : state.queue;
      return json({
        queue: items,
        history: state.history.slice(0, 30),
        settings: state.settings,
      });
    }

    // POST /api/queue (subir MP4 a Supabase Storage)
    if (method === "POST" && parts.length === 1) {
      const contentType = request.headers.get("content-type") || "";
      if (!contentType.includes("multipart/form-data")) {
        return json({ error: "Envía el video como multipart/form-data." }, 400);
      }

      const form = await request.formData();
      const file = form.get("video") || form.get("file");
      const title = String(form.get("title") || "Clip sin título").trim().slice(0, 80);

      if (!file || typeof file.arrayBuffer !== "function") {
        return json({ error: "Falta el archivo de video." }, 400);
      }

      const maxBytes = Number(state.settings.maxVideoBytes || MAX_VIDEO_BYTES);
      if (file.size > maxBytes) {
        const mb = (maxBytes / (1024 * 1024)).toFixed(0);
        return json({ error: `El video supera el límite permitido de ${mb} MB.` }, 413);
      }

      const ext = sanitizeExtension(file.name || "clip.mp4");
      if (!state.settings.allowedExtensions.includes(ext)) {
        return json({ error: "Formato no permitido. Usa MP4, WEBM o MOV." }, 400);
      }

      // Resolver autor por sesión si existe
      let author = String(form.get("author") || "Anon").trim().slice(0, 24) || "Anon";
      let authKey = null;
      const usersDoc = await readJsonState(cfg, USERS_PATH, { users: {}, sessions: {} });
      cleanExpiredSessions(usersDoc);

      const token = getBearerToken(request);
      if (token && usersDoc.sessions?.[token]) {
        authKey = usersDoc.sessions[token].key;
        const u = usersDoc.users[authKey];
        if (u) author = u.username;
      }

      const authorKey = authKey || normalizeUserKey(author);
      if (state.queue.length >= state.settings.maxQueue) {
        return json({ error: "La cola está llena por ahora." }, 429);
      }

      // Cooldown
      const cdSec = Number(state.settings.cooldownSeconds || 0);
      if (cdSec > 0 && authorKey) {
        const lastClip = [...state.queue, ...state.history].find(
          (c) => normalizeUserKey(c.author) === authorKey
        );
        if (lastClip?.createdAt) {
          const elapsedSec = (Date.now() - new Date(lastClip.createdAt).getTime()) / 1000;
          if (elapsedSec < cdSec) {
            return json(
              { error: `Espera ${Math.ceil(cdSec - elapsedSec)}s antes de enviar otro clip.` },
              429
            );
          }
        }
      }

      const id = `${Date.now()}-${randomHex(4)}`;
      const storagePath = `${CLIPS_PREFIX}/${id}${ext}`;
      const buffer = await file.arrayBuffer();
      await sbPutObject(cfg, storagePath, buffer, file.type || guessContentType(ext), false);

      const clip = {
        id,
        title,
        author,
        ext,
        size: file.size,
        storagePath,
        createdAt: new Date().toISOString(),
        status: "pending",
      };

      state.queue.push(clip);
      await writeJsonState(cfg, STATE_PATH, state);

      if (authKey && usersDoc.users[authKey]) {
        usersDoc.users[authKey].clipsSubmitted = (usersDoc.users[authKey].clipsSubmitted || 0) + 1;
        await writeJsonState(cfg, USERS_PATH, usersDoc);
      }

      return json({ clip }, 201);
    }

    // Rutas con :id
    const clipId = parts[1];
    const idx = state.queue.findIndex((c) => c.id === clipId);

    // GET /api/queue/:id/stream (soporta Range para <video>)
    if (method === "GET" && parts[2] === "stream") {
      if (idx === -1) return json({ error: "Clip no encontrado." }, 404);
      const clip = state.queue[idx];
      const extra = {};
      const range = request.headers.get("Range");
      if (range) extra.Range = range;

      const upstream = await sbGetObject(cfg, clip.storagePath, extra);
      if (!upstream.ok && upstream.status !== 206) {
        return json({ error: "No se pudo cargar el video desde Storage." }, upstream.status || 502);
      }

      const headers = new Headers();
      headers.set("Content-Type", upstream.headers.get("Content-Type") || guessContentType(clip.ext));
      headers.set("Accept-Ranges", upstream.headers.get("Accept-Ranges") || "bytes");
      headers.set("Cache-Control", "no-store");
      if (upstream.headers.get("Content-Length")) {
        headers.set("Content-Length", upstream.headers.get("Content-Length"));
      }
      if (upstream.headers.get("Content-Range")) {
        headers.set("Content-Range", upstream.headers.get("Content-Range"));
      }

      return new Response(upstream.body, {
        status: upstream.status,
        headers,
      });
    }

    // POST /api/queue/:id/rate (calificar / marcar Visto y borrar de Storage)
    if (method === "POST" && parts[2] === "rate") {
      if (!isStreamerKeyValid(request, env)) {
        return json({ error: "Clave de streamer inválida." }, 401);
      }
      if (idx === -1) return json({ error: "Clip no encontrado." }, 404);

      const body = await request.json().catch(() => ({}));
      const score = Math.max(-5, Math.min(5, Number(body.score ?? 0)));
      const markSeen = body.seen !== false;

      const clip = state.queue[idx];
      const authorKey = normalizeUserKey(clip.author);

      const usersDoc = await readJsonState(cfg, USERS_PATH, { users: {}, sessions: {} });
      if (authorKey && usersDoc.users[authorKey]) {
        usersDoc.users[authorKey].points = Math.max(0, (usersDoc.users[authorKey].points || 0) + score);
        usersDoc.users[authorKey].clipsRated = (usersDoc.users[authorKey].clipsRated || 0) + 1;
        await writeJsonState(cfg, USERS_PATH, usersDoc);
      }

      if (markSeen) {
        state.queue.splice(idx, 1);
        state.history.unshift({
          id: clip.id,
          title: clip.title,
          author: clip.author,
          score,
          seenAt: new Date().toISOString(),
        });
        state.history = state.history.slice(0, 50);

        if (state.settings.autoDeleteOnSeen !== false && clip.storagePath) {
          await sbDeleteObject(cfg, clip.storagePath);
        }
      }

      await writeJsonState(cfg, STATE_PATH, state);
      return json({ ok: true, deleted: markSeen, score });
    }

    // DELETE /api/queue/:id (cancelar / borrar clip)
    if (method === "DELETE" && parts.length === 2) {
      if (idx === -1) return json({ error: "Clip no encontrado." }, 404);
      const clip = state.queue[idx];

      // Permitir si es streamer o si es el autor autenticado
      let allowed = isStreamerKeyValid(request, env);
      if (!allowed) {
        const token = getBearerToken(request);
        const usersDoc = await readJsonState(cfg, USERS_PATH, { users: {}, sessions: {} });
        cleanExpiredSessions(usersDoc);
        const sess = usersDoc.sessions?.[token];
        if (sess && normalizeUserKey(clip.author) === sess.key) {
          allowed = true;
        }
      }
      if (!allowed) return json({ error: "No autorizado para borrar este clip." }, 403);

      state.queue.splice(idx, 1);
      await writeJsonState(cfg, STATE_PATH, state);
      if (clip.storagePath) {
        await sbDeleteObject(cfg, clip.storagePath);
      }
      return json({ ok: true, deletedId: clip.id });
    }
  }

  return json({ error: "Ruta no encontrada." }, 404);
}

export async function onRequest(context) {
  try {
    const url = new URL(context.request.url);
    const pathname = url.pathname;
    if (!pathname.startsWith("/api/")) {
      return context.next();
    }
    const subPath = pathname.slice("/api/".length);
    return await handleApi(context.request, context.env, subPath);
  } catch (err) {
    return json(
      { error: err?.message || "Error interno en Cloudflare Pages Function." },
      500
    );
  }
}
