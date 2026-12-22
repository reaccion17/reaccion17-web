const DEFAULT_USERS_LIST = [];
const DEFAULT_SESSIONS_DOC = { sessions: {} };
const DEFAULT_STATE_DOC = {
  items: [],
  queueItems: [],
  cooldown: { enabled: true, minutes: 90 },
  cooldownSettings: { enabled: true, minutes: 90 },
  maintenance: {
    enabled: false,
    message: "La recepción de videos está pausada temporalmente. Vuelve a intentarlo más tarde.",
  },
  leaderboard: [],
  leaderboardByUser: [],
  ratingHistory: [],
  lastUploadByUser: {},
};

function jsonResponse(data, status = 200, extraHeaders = {}) {
  return new Response(JSON.stringify(data), {
    status,
    headers: {
      "Content-Type": "application/json; charset=utf-8",
      "Cache-Control": "no-store",
      ...extraHeaders,
    },
  });
}

function getSupabaseConfig(env) {
  const url = String(env.SUPABASE_URL || "").trim().replace(/\/+$/, "");
  const bucket = String(env.SUPABASE_BUCKET || "reaccion17-videos").trim();
  const key = String(env.SUPABASE_SERVICE_ROLE_KEY || "").trim();
  if (!url || !bucket || !key) {
    throw new Error(
      "Faltan variables de Supabase en Cloudflare (SUPABASE_URL, SUPABASE_BUCKET, SUPABASE_SERVICE_ROLE_KEY)."
    );
  }
  return { url, bucket, key };
}

function encodeObjectPath(objectPath) {
  return String(objectPath || "")
    .split("/")
    .filter(Boolean)
    .map(encodeURIComponent)
    .join("/");
}

function isMissingObjectError(status, rawText) {
  if (status === 404) return true;
  if (status === 400) {
    const text = String(rawText || "");
    return (
      text.includes("NoSuchKey") ||
      text.includes("Object not found") ||
      text.includes('"statusCode":"404"')
    );
  }
  return false;
}

async function fetchSupabaseObject(env, objectPath, rangeHeader = "") {
  const { url, bucket, key } = getSupabaseConfig(env);
  const endpoint = `${url}/storage/v1/object/${encodeURIComponent(bucket)}/${encodeObjectPath(objectPath)}`;
  const headers = {
    Authorization: `Bearer ${key}`,
    apikey: key,
  };
  if (rangeHeader) headers.Range = rangeHeader;

  return await fetch(endpoint, { headers });
}

async function readSupabaseJson(env, objectPaths, fallbackValue) {
  const paths = Array.isArray(objectPaths) ? objectPaths : [objectPaths];
  let lastError = null;

  for (const objectPath of paths) {
    const res = await fetchSupabaseObject(env, objectPath);
    const rawText = await res.text().catch(() => "");

    if (isMissingObjectError(res.status, rawText)) continue;

    if (!res.ok) {
      lastError = new Error(`Supabase read ${objectPath} (${res.status}): ${rawText.slice(0, 140)}`);
      continue;
    }

    if (!rawText.trim()) return structuredClone(fallbackValue);

    try {
      return JSON.parse(rawText);
    } catch {
      return structuredClone(fallbackValue);
    }
  }

  if (lastError) throw lastError;
  return structuredClone(fallbackValue);
}

async function writeSupabaseJson(env, objectPath, payload) {
  const { url, bucket, key } = getSupabaseConfig(env);
  const endpoint = `${url}/storage/v1/object/${encodeURIComponent(bucket)}/${encodeObjectPath(objectPath)}`;

  const res = await fetch(endpoint, {
    method: "PUT",
    headers: {
      Authorization: `Bearer ${key}`,
      apikey: key,
      "Content-Type": "application/json; charset=utf-8",
      "x-upsert": "true",
    },
    body: JSON.stringify(payload, null, 2),
  });

  if (!res.ok) {
    const text = await res.text().catch(() => "");
    throw new Error(`Supabase write ${objectPath} (${res.status}): ${text.slice(0, 140)}`);
  }
}

async function uploadSupabaseBinary(env, objectPath, bytes, contentType) {
  const { url, bucket, key } = getSupabaseConfig(env);
  const endpoint = `${url}/storage/v1/object/${encodeURIComponent(bucket)}/${encodeObjectPath(objectPath)}`;

  const res = await fetch(endpoint, {
    method: "PUT",
    headers: {
      Authorization: `Bearer ${key}`,
      apikey: key,
      "Content-Type": contentType || "application/octet-stream",
      "x-upsert": "true",
    },
    body: bytes,
  });

  if (!res.ok) {
    const text = await res.text().catch(() => "");
    throw new Error(`Supabase upload ${objectPath} (${res.status}): ${text.slice(0, 140)}`);
  }
}

function normalizeUsersDoc(raw) {
  const users = {};
  let sourceFormat = "array";
  let inlineSessions = {};

  if (Array.isArray(raw)) {
    for (const item of raw) {
      if (!item || typeof item !== "object") continue;
      const key = String(item.key || item.username || "").trim().toLowerCase();
      if (!key) continue;
      users[key] = { ...item, key };
    }
    return { users, _sourceFormat: sourceFormat, _inlineSessions: inlineSessions };
  }

  sourceFormat = "object";
  const doc = raw && typeof raw === "object" ? { ...raw } : {};

  if (doc.users && typeof doc.users === "object" && !Array.isArray(doc.users)) {
    for (const [k, v] of Object.entries(doc.users)) {
      if (v && typeof v === "object") {
        const key = String(v.key || k).trim().toLowerCase();
        users[key] = { ...v, key };
      }
    }
  } else {
    for (const [k, v] of Object.entries(doc)) {
      if (k === "sessions" || !v || typeof v !== "object" || Array.isArray(v)) continue;
      const key = String(v.key || k).trim().toLowerCase();
      users[key] = { ...v, key };
    }
  }

  if (doc.sessions && typeof doc.sessions === "object" && !Array.isArray(doc.sessions)) {
    inlineSessions = doc.sessions;
  }

  return { users, _sourceFormat: sourceFormat, _inlineSessions: inlineSessions };
}

function serializeUsersDoc(usersDoc) {
  const list = Object.values(usersDoc.users || {});
  if (usersDoc._sourceFormat === "object") {
    return {
      users: Object.fromEntries(list.map((u) => [u.key, u])),
      sessions: usersDoc._inlineSessions || {},
    };
  }
  return list;
}

function normalizeSessionsDoc(raw, inlineSessions = {}) {
  const doc = raw && typeof raw === "object" && !Array.isArray(raw) ? { ...raw } : {};
  const sessions =
    doc.sessions && typeof doc.sessions === "object" && !Array.isArray(doc.sessions)
      ? { ...doc.sessions }
      : {};

  for (const [token, sess] of Object.entries(inlineSessions || {})) {
    if (!sessions[token] && sess && typeof sess === "object") sessions[token] = sess;
  }
  return { sessions };
}

function normalizeStateDoc(raw) {
  const doc = raw && typeof raw === "object" && !Array.isArray(raw) ? { ...raw } : {};

  const items = Array.isArray(doc.items)
    ? doc.items
    : Array.isArray(doc.queueItems)
      ? doc.queueItems
      : Array.isArray(doc.queue)
        ? doc.queue
        : [];
  const queueItems = Array.isArray(doc.queueItems) ? doc.queueItems : items;

  const cooldown =
    doc.cooldown && typeof doc.cooldown === "object" && !Array.isArray(doc.cooldown)
      ? doc.cooldown
      : doc.cooldownSettings && typeof doc.cooldownSettings === "object"
        ? doc.cooldownSettings
        : DEFAULT_STATE_DOC.cooldown;

  const cooldownSettings =
    doc.cooldownSettings && typeof doc.cooldownSettings === "object"
      ? doc.cooldownSettings
      : cooldown;

  const maintenance =
    doc.maintenance && typeof doc.maintenance === "object" && !Array.isArray(doc.maintenance)
      ? {
          enabled: Boolean(doc.maintenance.enabled),
          message:
            typeof doc.maintenance.message === "string"
              ? doc.maintenance.message
              : DEFAULT_STATE_DOC.maintenance.message,
        }
      : {
          enabled: Boolean(doc.maintenance),
          message: DEFAULT_STATE_DOC.maintenance.message,
        };

  const leaderboard = Array.isArray(doc.leaderboard) ? doc.leaderboard : [];
  const leaderboardByUser = Array.isArray(doc.leaderboardByUser)
    ? doc.leaderboardByUser
    : leaderboard.map((entry) => [entry?.key || "", entry]).filter(([k]) => Boolean(k));

  const ratingHistory = Array.isArray(doc.ratingHistory)
    ? doc.ratingHistory
    : Array.isArray(doc.history)
      ? doc.history
      : [];

  const lastUploadByUser =
    doc.lastUploadByUser && typeof doc.lastUploadByUser === "object" && !Array.isArray(doc.lastUploadByUser)
      ? doc.lastUploadByUser
      : doc.cooldowns && typeof doc.cooldowns === "object"
        ? doc.cooldowns
        : {};

  return {
    ...doc,
    items,
    queueItems,
    cooldown,
    cooldownSettings,
    maintenance,
    leaderboard,
    leaderboardByUser,
    ratingHistory,
    lastUploadByUser,
  };
}

function timingSafeEqualHex(a, b) {
  if (typeof a !== "string" || typeof b !== "string" || a.length !== b.length) return false;
  let diff = 0;
  for (let i = 0; i < a.length; i++) diff |= a.charCodeAt(i) ^ b.charCodeAt(i);
  return diff === 0;
}

async function hashPasswordCf(password, saltHex = null, iterations = 100000) {
  const enc = new TextEncoder();
  const saltBytes = saltHex
    ? Uint8Array.from(saltHex.match(/.{1,2}/g).map((h) => parseInt(h, 16)))
    : crypto.getRandomValues(new Uint8Array(16));

  const saltOut = Array.from(saltBytes, (b) => b.toString(16).padStart(2, "0")).join("");
  const keyMaterial = await crypto.subtle.importKey(
    "raw",
    enc.encode(password),
    "PBKDF2",
    false,
    ["deriveBits"]
  );
  const bits = await crypto.subtle.deriveBits(
    { name: "PBKDF2", salt: saltBytes, iterations, hash: "SHA-256" },
    keyMaterial,
    256
  );
  const hashOut = Array.from(new Uint8Array(bits), (b) => b.toString(16).padStart(2, "0")).join("");
  return `cf:${iterations}:${saltOut}:${hashOut}`;
}

async function verifyPasswordCf(password, storedHash) {
  if (typeof storedHash !== "string" || !storedHash.startsWith("cf:")) return false;
  const parts = storedHash.split(":");
  if (parts.length !== 4) return false;
  const iterations = Number(parts[1]);
  const saltHex = parts[2];
  const expectedHex = parts[3];
  if (!Number.isFinite(iterations) || iterations <= 0 || !saltHex || !expectedHex) return false;

  const computed = await hashPasswordCf(password, saltHex, iterations);
  const computedHex = computed.split(":")[3] || "";
  return timingSafeEqualHex(computedHex, expectedHex);
}

function getBearerToken(request) {
  const auth = request.headers.get("Authorization") || "";
  if (auth.toLowerCase().startsWith("bearer ")) return auth.slice(7).trim();
  return (
    request.headers.get("x-session-token") ||
    request.headers.get("x-auth-token") ||
    ""
  ).trim();
}

function generateToken() {
  const bytes = crypto.getRandomValues(new Uint8Array(24));
  return Array.from(bytes, (b) => b.toString(16).padStart(2, "0")).join("");
}

async function loadUsersDoc(env) {
  const raw = await readSupabaseJson(env, ["users.json", "state/users.json"], DEFAULT_USERS_LIST);
  return normalizeUsersDoc(raw);
}

async function loadSessionsDoc(env, inlineSessions = {}) {
  const raw = await readSupabaseJson(env, ["sessions.json", "state/sessions.json"], DEFAULT_SESSIONS_DOC);
  return normalizeSessionsDoc(raw, inlineSessions);
}

async function loadStateDoc(env) {
  const raw = await readSupabaseJson(env, ["state.json", "state/state.json"], DEFAULT_STATE_DOC);
  return normalizeStateDoc(raw);
}

async function isAdminAuthorized(request, env, body = null) {
  const expected = String(env.STREAMER_KEY || "").trim();
  const provided = (
    request.headers.get("x-streamer-key") ||
    request.headers.get("x-admin-key") ||
    body?.streamerKey ||
    body?.adminKey ||
    ""
  ).trim();
  if (expected && provided && provided === expected) return true;

  const token = getBearerToken(request);
  if (token) {
    const usersDoc = await loadUsersDoc(env);
    const sessionsDoc = await loadSessionsDoc(env, usersDoc._inlineSessions);
    const session = sessionsDoc.sessions[token];
    if (session) {
      const userKey = String(session.userKey || "").toLowerCase();
      const user = usersDoc.users[userKey];
      const role = user?.role || (userKey === "rafahh" || userKey === "denora17" ? "admin" : "user");
      if (role === "admin") return true;
    }
  }

  const actorKey = String(body?.actor || body?.username || body?.user || "")
    .trim()
    .toLowerCase();
  if (!expected && (actorKey === "rafahh" || actorKey === "denora17")) return true;

  return false;
}

function getUserRankInfo(state, userKey) {
  const key = String(userKey || "").trim().toLowerCase();
  const fromList = Array.isArray(state.leaderboard)
    ? state.leaderboard.find((entry) => String(entry?.key || "").toLowerCase() === key)
    : null;
  if (fromList) return fromList;

  if (Array.isArray(state.leaderboardByUser)) {
    const pair = state.leaderboardByUser.find(
      ([k]) => String(k || "").toLowerCase() === key
    );
    if (pair && pair[1]) return pair[1];
  }
  return null;
}

function syncLeaderboard(state, userKey, username, deltaScore) {
  const key = String(userKey || "").trim().toLowerCase();
  if (!key || !Number.isFinite(deltaScore)) return;

  const list = Array.isArray(state.leaderboard) ? [...state.leaderboard] : [];
  let idx = list.findIndex((e) => String(e?.key || "").toLowerCase() === key);
  if (idx === -1) {
    list.push({
      key,
      username: username || key,
      totalScore: 0,
      videosCount: 0,
      ratingsCount: 0,
      avgScore: 0,
    });
    idx = list.length - 1;
  }

  const entry = { ...list[idx] };
  entry.username = username || entry.username || key;
  entry.totalScore = Number(entry.totalScore || 0) + deltaScore;
  entry.ratingsCount = Number(entry.ratingsCount || 0) + 1;
  entry.avgScore = Number((entry.totalScore / Math.max(1, entry.ratingsCount)).toFixed(2));
  list[idx] = entry;

  list.sort((a, b) => Number(b.totalScore || 0) - Number(a.totalScore || 0));
  state.leaderboard = list;
  state.leaderboardByUser = list.map((e) => [e.key, e]);
}

async function resolveVideoObjectPath(env, state, idOrPath) {
  const clean = decodeURIComponent(String(idOrPath || "").trim());
  const candidates = [];

  if (clean.startsWith("videos/")) candidates.push(clean);
  if (clean.startsWith("api/videos/")) candidates.push(clean.slice(4));

  const idOnly = clean.replace(/^.*\//, "").replace(/\.(mp4|webm|mov)$/i, "");
  const allItems = [...(state.items || []), ...(state.queueItems || [])];
  const found = allItems.find(
    (it) =>
      String(it?.id || "") === idOnly ||
      String(it?.objectPath || "").endsWith(`/${clean}`) ||
      String(it?.fileName || "") === clean
  );

  if (found?.objectPath) candidates.unshift(String(found.objectPath));
  if (found?.storagePath) candidates.unshift(String(found.storagePath));
  if (found?.file) candidates.unshift(String(found.file));

  for (const ext of ["mp4", "webm", "mov"]) {
    candidates.push(`videos/${idOnly}.${ext}`);
    candidates.push(`${idOnly}.${ext}`);
  }

  for (const candidate of [...new Set(candidates.filter(Boolean))]) {
    const probe = await fetchSupabaseObject(env, candidate);
    if (probe.ok || probe.status === 206) {
      return { objectPath: candidate, initialRes: probe };
    }
  }
  return null;
}

async function handleVideoProxy(request, env, idOrPath) {
  const state = await loadStateDoc(env);
  const range = request.headers.get("range") || "";
  const resolved = await resolveVideoObjectPath(env, state, idOrPath);
  if (!resolved) {
    return jsonResponse({ error: "Video no encontrado en Supabase Storage." }, 404);
  }

  const res =
    range && resolved.initialRes.status === 200
      ? await fetchSupabaseObject(env, resolved.objectPath, range)
      : resolved.initialRes;

  const outHeaders = new Headers();
  for (const h of [
    "content-type",
    "content-length",
    "content-range",
    "accept-ranges",
    "cache-control",
  ]) {
    const val = res.headers.get(h);
    if (val) outHeaders.set(h, val);
  }
  if (!outHeaders.has("content-type")) outHeaders.set("content-type", "video/mp4");
  if (!outHeaders.has("accept-ranges")) outHeaders.set("accept-ranges", "bytes");
  if (!outHeaders.has("cache-control")) outHeaders.set("cache-control", "public, max-age=3600");

  return new Response(res.body, { status: res.status, headers: outHeaders });
}

async function handleRegister(request, env) {
  let body = {};
  try {
    body = await request.json();
  } catch {
    return jsonResponse({ error: "JSON inválido." }, 400);
  }

  const username = String(body.username || "").trim();
  const password = String(body.password || "");
  const userKey = username.toLowerCase();

  if (!/^[a-zA-Z0-9_.-]{2,24}$/.test(username)) {
    return jsonResponse({ error: "Usuario inválido (2-24 caracteres, sin espacios)." }, 400);
  }
  if (password.length < 4) {
    return jsonResponse({ error: "La contraseña debe tener al menos 4 caracteres." }, 400);
  }

  const usersDoc = await loadUsersDoc(env);
  if (usersDoc.users[userKey]) {
    return jsonResponse({ error: "Ese usuario ya existe." }, 409);
  }

  const passwordHash = await hashPasswordCf(password);
  const isAdmin = userKey === "rafahh" || userKey === "denora17";

  usersDoc.users[userKey] = {
    key: userKey,
    username,
    passwordHash,
    role: isAdmin ? "admin" : "user",
    createdAt: Date.now(),
  };

  await writeSupabaseJson(env, "users.json", serializeUsersDoc(usersDoc));

  const sessionsDoc = await loadSessionsDoc(env, usersDoc._inlineSessions);
  const token = generateToken();
  sessionsDoc.sessions[token] = { username, userKey, createdAt: Date.now() };
  await writeSupabaseJson(env, "sessions.json", sessionsDoc);

  const state = await loadStateDoc(env);
  const rankEntry = getUserRankInfo(state, userKey);

  return jsonResponse({
    ok: true,
    token,
    user: {
      key: userKey,
      username,
      role: usersDoc.users[userKey].role,
      totalScore: Number(rankEntry?.totalScore || 0),
      rank: rankEntry?.rank || null,
    },
  });
}

async function handleLogin(request, env) {
  let body = {};
  try {
    body = await request.json();
  } catch {
    return jsonResponse({ error: "JSON inválido." }, 400);
  }

  const usernameRaw = String(body.username || "").trim();
  const password = String(body.password || "");
  const userKey = usernameRaw.toLowerCase();

  if (!userKey || !password) {
    return jsonResponse({ error: "Usuario y contraseña obligatorios." }, 400);
  }

  const usersDoc = await loadUsersDoc(env);
  const user = usersDoc.users[userKey];
  if (!user || typeof user !== "object") {
    return jsonResponse({ error: "Usuario o contraseña incorrectos." }, 401);
  }

  const storedHash = String(user.passwordHash || user.hash || "");
  if (!storedHash.startsWith("cf:")) {
    return jsonResponse(
      {
        error: "Cuenta en formato anterior (salt:hash). Migra users.json a hashes cf:.",
        code: "LEGACY_HASH",
      },
      401
    );
  }

  const ok = await verifyPasswordCf(password, storedHash);
  if (!ok) return jsonResponse({ error: "Usuario o contraseña incorrectos." }, 401);

  const sessionsDoc = await loadSessionsDoc(env, usersDoc._inlineSessions);
  const token = generateToken();
  sessionsDoc.sessions[token] = {
    username: user.username || usernameRaw,
    userKey,
    createdAt: Date.now(),
  };
  await writeSupabaseJson(env, "sessions.json", sessionsDoc);

  const state = await loadStateDoc(env);
  const rankEntry = getUserRankInfo(state, userKey);

  return jsonResponse({
    ok: true,
    token,
    user: {
      key: userKey,
      username: user.username || usernameRaw,
      role: user.role || (userKey === "rafahh" || userKey === "denora17" ? "admin" : "user"),
      totalScore: Number(rankEntry?.totalScore || 0),
      rank: rankEntry?.rank || null,
    },
  });
}

async function handleAuthMe(request, env) {
  const token = getBearerToken(request);
  if (!token) return jsonResponse({ error: "No autenticado." }, 401);

  const usersDoc = await loadUsersDoc(env);
  const sessionsDoc = await loadSessionsDoc(env, usersDoc._inlineSessions);
  const session = sessionsDoc.sessions[token];
  if (!session) return jsonResponse({ error: "Sesión inválida o expirada." }, 401);

  const userKey = String(session.userKey || "").toLowerCase();
  const user = usersDoc.users[userKey];
  if (!user) return jsonResponse({ error: "Usuario no encontrado." }, 401);

  const state = await loadStateDoc(env);
  const rankEntry = getUserRankInfo(state, userKey);

  return jsonResponse({
    ok: true,
    user: {
      key: userKey,
      username: user.username || session.username,
      role: user.role || (userKey === "rafahh" || userKey === "denora17" ? "admin" : "user"),
      totalScore: Number(rankEntry?.totalScore || 0),
      rank: rankEntry?.rank || null,
    },
  });
}

async function handleLogout(request, env) {
  const token = getBearerToken(request);
  if (token) {
    const usersDoc = await loadUsersDoc(env);
    const sessionsDoc = await loadSessionsDoc(env, usersDoc._inlineSessions);
    if (sessionsDoc.sessions[token]) {
      delete sessionsDoc.sessions[token];
      await writeSupabaseJson(env, "sessions.json", sessionsDoc);
    }
  }
  return jsonResponse({ ok: true });
}

async function handleUploadQueue(request, env) {
  const state = await loadStateDoc(env);
  if (state.maintenance?.enabled) {
    return jsonResponse(
      { error: state.maintenance.message || "La recepción de videos está en mantenimiento." },
      503
    );
  }

  const contentType = request.headers.get("content-type") || "";
  if (!contentType.includes("multipart/form-data")) {
    return jsonResponse({ error: "Se esperaba multipart/form-data." }, 400);
  }

  const formData = await request.formData();
  const file = formData.get("video") || formData.get("file");
  if (!file || typeof file.arrayBuffer !== "function") {
    return jsonResponse({ error: "No se adjuntó ningún video." }, 400);
  }

  const token = getBearerToken(request);
  let userKey = String(formData.get("userKey") || formData.get("username") || "invitado")
    .trim()
    .toLowerCase();
  let username = String(formData.get("username") || userKey || "Invitado").trim();

  if (token) {
    const usersDoc = await loadUsersDoc(env);
    const sessionsDoc = await loadSessionsDoc(env, usersDoc._inlineSessions);
    const session = sessionsDoc.sessions[token];
    if (session) {
      userKey = String(session.userKey || userKey).toLowerCase();
      username = String(session.username || username);
    }
  }

  const cooldownEnabled = Boolean(state.cooldown?.enabled ?? state.cooldownSettings?.enabled ?? true);
  const cooldownMinutes = Number(state.cooldown?.minutes ?? state.cooldownSettings?.minutes ?? 90);
  const isAdmin = userKey === "rafahh" || userKey === "denora17";
  const lastUpload = Number(state.lastUploadByUser[userKey] || 0);
  if (!isAdmin && cooldownEnabled && lastUpload) {
    const until = lastUpload + cooldownMinutes * 60 * 1000;
    if (Date.now() < until) {
      return jsonResponse(
        { error: "Estás en cooldown. Espera antes de enviar otro video.", remainingMs: until - Date.now() },
        429
      );
    }
  }

  const origName = String(file.name || "clip.mp4");
  const extMatch = origName.toLowerCase().match(/\.(mp4|webm|mov)$/);
  const ext = extMatch ? extMatch[1] : "mp4";
  const id = `vid_${Date.now()}_${Math.random().toString(36).slice(2, 7)}`;
  const objectPath = `videos/${id}.${ext}`;
  const bytes = new Uint8Array(await file.arrayBuffer());

  await uploadSupabaseBinary(env, objectPath, bytes, file.type || `video/${ext}`);

  const newItem = {
    id,
    userKey,
    username,
    title: String(formData.get("title") || origName).trim(),
    objectPath,
    videoUrl: `/api/stream/${id}`,
    streamUrl: `/api/stream/${id}`,
    createdAt: Date.now(),
    status: "queued",
    watched: false,
    rating: null,
  };

  const nextItems = Array.isArray(state.items) ? [...state.items, newItem] : [newItem];
  state.items = nextItems;
  state.queueItems = nextItems;
  state.lastUploadByUser[userKey] = Date.now();

  await writeSupabaseJson(env, "state.json", state);

  return jsonResponse({ ok: true, id, item: newItem, queue: state.queueItems }, 201);
}

async function handleQueueMutation(request, env, route) {
  let body = {};
  try {
    body = await request.json();
  } catch {
    body = {};
  }

  if (!(await isAdminAuthorized(request, env, body))) {
    return jsonResponse({ error: "No autorizado." }, 401);
  }

  const url = new URL(request.url);
  const id = String(
    body.id || body.videoId || body.itemId || url.searchParams.get("id") || ""
  ).trim();
  if (!id) {
    return jsonResponse({ error: "Falta el id del video." }, 400);
  }

  const state = await loadStateDoc(env);
  const list = Array.isArray(state.items)
    ? [...state.items]
    : Array.isArray(state.queueItems)
      ? [...state.queueItems]
      : [];

  const target = list.find((item) => String(item?.id || "") === id);
  const isRate = route.endsWith("/rate") || route.endsWith("/score") || request.method === "PATCH";
  const isDelete =
    request.method === "DELETE" ||
    route.endsWith("/seen") ||
    route.endsWith("/watched") ||
    route.endsWith("/remove") ||
    route.endsWith("/delete") ||
    Boolean(body.watched) ||
    Boolean(body.seen);

  if (isRate && body.rating !== undefined && body.rating !== null) {
    const rating = Number(body.rating);
    if (Number.isFinite(rating) && rating >= -5 && rating <= 5) {
      const ownerKey = String(target?.userKey || target?.username || body.userKey || body.username || "")
        .trim()
        .toLowerCase();
      const ownerName = target?.username || body.username || ownerKey;
      if (target) target.rating = rating;
      state.ratingHistory = [
        ...(Array.isArray(state.ratingHistory) ? state.ratingHistory : []),
        {
          id,
          userKey: ownerKey,
          username: ownerName,
          rating,
          timestamp: Date.now(),
        },
      ];
      syncLeaderboard(state, ownerKey, ownerName, rating);
    }
  }

  const remaining = isDelete
    ? list.filter((item) => String(item?.id || "") !== id)
    : list;

  state.items = remaining;
  state.queueItems = remaining;
  await writeSupabaseJson(env, "state.json", state);

  return jsonResponse({
    ok: true,
    removedId: isDelete ? id : null,
    items: state.items,
    queue: state.queueItems,
    queueItems: state.queueItems,
    leaderboard: state.leaderboard,
    leaderboardByUser: state.leaderboardByUser,
  });
}

export async function onRequest(context) {
  const { request, env, params } = context;
  const route = Array.isArray(params?.route)
    ? params.route.join("/")
    : String(params?.route || "");

  if (request.method === "OPTIONS") return new Response(null, { status: 204 });

  try {
    if (request.method === "GET" && route === "health") {
      const { bucket } = getSupabaseConfig(env);
      return jsonResponse({ ok: true, storage: "supabase", bucket });
    }

    if (request.method === "POST" && route === "auth/register") return await handleRegister(request, env);
    if (request.method === "POST" && route === "auth/login") return await handleLogin(request, env);
    if (request.method === "GET" && route === "auth/me") return await handleAuthMe(request, env);
    if (request.method === "POST" && route === "auth/logout") return await handleLogout(request, env);

    if (request.method === "GET" && (route === "maintenance" || route === "settings/maintenance")) {
      const state = await loadStateDoc(env);
      return jsonResponse({
        ok: true,
        enabled: state.maintenance.enabled,
        message: state.maintenance.message,
        maintenance: state.maintenance,
      });
    }

    if (
      (route === "maintenance" || route === "settings/maintenance") &&
      (request.method === "PUT" || request.method === "POST" || request.method === "PATCH")
    ) {
      let body = {};
      try {
        body = await request.json();
      } catch {
        return jsonResponse({ error: "JSON inválido." }, 400);
      }
      if (!(await isAdminAuthorized(request, env, body))) {
        return jsonResponse({ error: "No autorizado." }, 401);
      }
      const state = await loadStateDoc(env);
      state.maintenance = {
        enabled:
          typeof body.enabled === "boolean"
            ? body.enabled
            : Boolean(body.maintenance?.enabled ?? state.maintenance.enabled),
        message:
          typeof body.message === "string"
            ? body.message
            : typeof body.maintenance?.message === "string"
              ? body.maintenance.message
              : state.maintenance.message,
      };
      await writeSupabaseJson(env, "state.json", state);
      return jsonResponse({
        ok: true,
        enabled: state.maintenance.enabled,
        message: state.maintenance.message,
        maintenance: state.maintenance,
      });
    }

    if (request.method === "GET" && (route === "cooldown" || route === "settings/cooldown")) {
      const url = new URL(request.url);
      const userKey = String(url.searchParams.get("user") || "").trim().toLowerCase();
      const state = await loadStateDoc(env);
      const lastUpload = Number(state.lastUploadByUser[userKey] || 0);
      const minutes = Number(state.cooldown?.minutes ?? state.cooldownSettings?.minutes ?? 90);
      const enabled = Boolean(state.cooldown?.enabled ?? state.cooldownSettings?.enabled ?? true);
      const until = enabled && lastUpload ? lastUpload + minutes * 60 * 1000 : 0;
      const remainingMs = Math.max(0, until - Date.now());
      return jsonResponse({
        ok: true,
        enabled,
        minutes,
        remainingMs,
        until,
        cooldown: state.cooldown,
      });
    }

    if (
      (route === "cooldown" || route === "settings/cooldown") &&
      (request.method === "PUT" || request.method === "POST" || request.method === "PATCH")
    ) {
      let body = {};
      try {
        body = await request.json();
      } catch {
        return jsonResponse({ error: "JSON inválido." }, 400);
      }
      if (!(await isAdminAuthorized(request, env, body))) {
        return jsonResponse({ error: "No autorizado." }, 401);
      }
      const state = await loadStateDoc(env);
      const current = state.cooldown || state.cooldownSettings || { enabled: true, minutes: 90 };
      const minutes = Number(body.minutes ?? body.cooldown?.minutes ?? current.minutes ?? 90);
      const enabled =
        typeof body.enabled === "boolean"
          ? body.enabled
          : Boolean(body.cooldown?.enabled ?? current.enabled);

      state.cooldown = { enabled, minutes: Number.isFinite(minutes) ? minutes : 90 };
      state.cooldownSettings = { ...state.cooldown };
      await writeSupabaseJson(env, "state.json", state);
      return jsonResponse({
        ok: true,
        enabled: state.cooldown.enabled,
        minutes: state.cooldown.minutes,
        cooldown: state.cooldown,
        cooldownSettings: state.cooldownSettings,
      });
    }

    if (request.method === "GET" && (route === "queue" || route === "state")) {
      const state = await loadStateDoc(env);
      return jsonResponse({
        ok: true,
        items: state.items,
        queue: state.queueItems,
        queueItems: state.queueItems,
        cooldown: state.cooldown,
        cooldownSettings: state.cooldownSettings,
        maintenance: state.maintenance,
        leaderboard: state.leaderboard,
        leaderboardByUser: state.leaderboardByUser,
        lastUploadByUser: state.lastUploadByUser,
      });
    }

    if (request.method === "POST" && route === "queue") {
      return await handleUploadQueue(request, env);
    }

    if (
      route.startsWith("queue/") &&
      (request.method === "POST" || request.method === "DELETE" || request.method === "PATCH")
    ) {
      return await handleQueueMutation(request, env, route);
    }

    if (request.method === "GET" && route === "feed") {
      if (!(await isAdminAuthorized(request, env))) {
        return jsonResponse({ error: "No autorizado para el Feed." }, 401);
      }
      const state = await loadStateDoc(env);
      return jsonResponse({
        ok: true,
        items: state.items,
        queue: state.queueItems,
        queueItems: state.queueItems,
        history: state.ratingHistory,
        ratingHistory: state.ratingHistory,
        leaderboard: state.leaderboard,
        leaderboardByUser: state.leaderboardByUser,
        maintenance: state.maintenance,
      });
    }

    if (
      request.method === "GET" &&
      (route.startsWith("stream") || route.startsWith("videos/") || /^vid_[a-zA-Z0-9_.-]+$/.test(route))
    ) {
      const url = new URL(request.url);
      const target =
        url.searchParams.get("id") ||
        url.searchParams.get("video") ||
        url.searchParams.get("path") ||
        route.replace(/^stream\/?/, "");
      return await handleVideoProxy(request, env, target);
    }

    return jsonResponse({ error: "Ruta no encontrada." }, 404);
  } catch (err) {
    return jsonResponse(
      { error: err instanceof Error ? err.message : "Error interno del servidor." },
      500
    );
  }
}
