const DEFAULT_USERS_DOC = { users: {}, sessions: {} };
const DEFAULT_STATE_DOC = {
  queue: [],
  history: [],
  cooldowns: {},
  maintenance: false,
  scores: {},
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

async function fetchSupabaseObject(env, objectPath) {
  const { url, bucket, key } = getSupabaseConfig(env);
  const endpoint = `${url}/storage/v1/object/${encodeURIComponent(bucket)}/${encodeObjectPath(objectPath)}`;

  return await fetch(endpoint, {
    headers: {
      Authorization: `Bearer ${key}`,
      apikey: key,
    },
  });
}

async function readSupabaseJson(env, objectPaths, fallbackValue) {
  const paths = Array.isArray(objectPaths) ? objectPaths : [objectPaths];
  let lastError = null;

  for (const objectPath of paths) {
    const res = await fetchSupabaseObject(env, objectPath);
    const rawText = await res.text().catch(() => "");

    if (isMissingObjectError(res.status, rawText)) {
      continue;
    }

    if (!res.ok) {
      lastError = new Error(
        `Supabase read ${objectPath} (${res.status}): ${rawText.slice(0, 140)}`
      );
      continue;
    }

    if (!rawText.trim()) {
      return structuredClone(fallbackValue);
    }

    try {
      return JSON.parse(rawText);
    } catch {
      return structuredClone(fallbackValue);
    }
  }

  if (lastError) {
    throw lastError;
  }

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

function normalizeUsersDoc(raw) {
  const doc = raw && typeof raw === "object" && !Array.isArray(raw) ? { ...raw } : {};

  if (!doc.users || typeof doc.users !== "object" || Array.isArray(doc.users)) {
    const entries = Object.entries(doc).filter(
      ([k, v]) =>
        k !== "users" &&
        k !== "sessions" &&
        v &&
        typeof v === "object" &&
        !Array.isArray(v)
    );
    doc.users = Object.fromEntries(
      entries.map(([k, v]) => [String(k).trim().toLowerCase(), v])
    );
    for (const [k] of entries) delete doc[k];
  } else {
    const normalizedUsers = {};
    for (const [k, v] of Object.entries(doc.users)) {
      if (v && typeof v === "object") {
        normalizedUsers[String(k).trim().toLowerCase()] = v;
      }
    }
    doc.users = normalizedUsers;
  }

  if (!doc.sessions || typeof doc.sessions !== "object" || Array.isArray(doc.sessions)) {
    doc.sessions = {};
  }

  return doc;
}

function normalizeStateDoc(raw) {
  const doc = raw && typeof raw === "object" && !Array.isArray(raw) ? { ...raw } : {};
  if (!Array.isArray(doc.queue)) doc.queue = [];
  if (!Array.isArray(doc.history)) doc.history = [];
  if (!doc.cooldowns || typeof doc.cooldowns !== "object" || Array.isArray(doc.cooldowns)) {
    doc.cooldowns = {};
  }
  if (typeof doc.maintenance !== "boolean") {
    doc.maintenance = Boolean(doc.maintenance);
  }
  if (!doc.scores || typeof doc.scores !== "object" || Array.isArray(doc.scores)) {
    doc.scores = {};
  }
  return doc;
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
  return (request.headers.get("x-session-token") || "").trim();
}

function isStreamerAuthorized(request, env) {
  const expected = String(env.STREAMER_KEY || "").trim();
  if (!expected) return false;
  const provided = (
    request.headers.get("x-streamer-key") ||
    request.headers.get("x-admin-key") ||
    ""
  ).trim();
  return Boolean(provided) && provided === expected;
}

function generateToken() {
  const bytes = crypto.getRandomValues(new Uint8Array(24));
  return Array.from(bytes, (b) => b.toString(16).padStart(2, "0")).join("");
}

async function loadUsersDoc(env) {
  const raw = await readSupabaseJson(env, ["users.json", "state/users.json"], DEFAULT_USERS_DOC);
  return normalizeUsersDoc(raw);
}

async function loadStateDoc(env) {
  const raw = await readSupabaseJson(env, ["state.json", "state/state.json"], DEFAULT_STATE_DOC);
  return normalizeStateDoc(raw);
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
    username,
    passwordHash,
    role: isAdmin ? "admin" : "user",
    points: 0,
    createdAt: Date.now(),
  };

  const token = generateToken();
  usersDoc.sessions[token] = {
    username,
    userKey,
    createdAt: Date.now(),
  };

  await writeSupabaseJson(env, "users.json", usersDoc);

  return jsonResponse({
    ok: true,
    token,
    user: {
      username,
      role: usersDoc.users[userKey].role,
      points: 0,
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

  const storedHash = user.passwordHash || user.hash || "";
  const ok = await verifyPasswordCf(password, storedHash);
  if (!ok) {
    return jsonResponse({ error: "Usuario o contraseña incorrectos." }, 401);
  }

  const token = generateToken();
  usersDoc.sessions[token] = {
    username: user.username || usernameRaw,
    userKey,
    createdAt: Date.now(),
  };

  await writeSupabaseJson(env, "users.json", usersDoc);

  return jsonResponse({
    ok: true,
    token,
    user: {
      username: user.username || usernameRaw,
      role: user.role || "user",
      points: Number(user.points || 0),
    },
  });
}

async function handleAuthMe(request, env) {
  const token = getBearerToken(request);
  if (!token) return jsonResponse({ error: "No autenticado." }, 401);

  const usersDoc = await loadUsersDoc(env);
  const session = usersDoc.sessions[token];
  if (!session) return jsonResponse({ error: "Sesión inválida o expirada." }, 401);

  const user = usersDoc.users[session.userKey];
  if (!user) return jsonResponse({ error: "Usuario no encontrado." }, 401);

  return jsonResponse({
    ok: true,
    user: {
      username: user.username || session.username,
      role: user.role || "user",
      points: Number(user.points || 0),
    },
  });
}

async function handleLogout(request, env) {
  const token = getBearerToken(request);
  if (token) {
    const usersDoc = await loadUsersDoc(env);
    if (usersDoc.sessions[token]) {
      delete usersDoc.sessions[token];
      await writeSupabaseJson(env, "users.json", usersDoc);
    }
  }
  return jsonResponse({ ok: true });
}

async function handleVideoProxy(request, env, objectPath) {
  const res = await fetchSupabaseObject(env, objectPath);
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
  if (!outHeaders.has("cache-control")) outHeaders.set("cache-control", "public, max-age=3600");

  return new Response(res.body, {
    status: res.status,
    headers: outHeaders,
  });
}

export async function onRequest(context) {
  const { request, env, params } = context;
  const route = Array.isArray(params?.route)
    ? params.route.join("/")
    : String(params?.route || "");

  if (request.method === "OPTIONS") {
    return new Response(null, { status: 204 });
  }

  try {
    if (request.method === "GET" && route === "health") {
      const { bucket } = getSupabaseConfig(env);
      return jsonResponse({ ok: true, storage: "supabase", bucket });
    }

    if (request.method === "POST" && route === "auth/register") {
      return await handleRegister(request, env);
    }

    if (request.method === "POST" && route === "auth/login") {
      return await handleLogin(request, env);
    }

    if (request.method === "GET" && route === "auth/me") {
      return await handleAuthMe(request, env);
    }

    if (request.method === "POST" && route === "auth/logout") {
      return await handleLogout(request, env);
    }

    if (request.method === "GET" && route === "maintenance") {
      const state = await loadStateDoc(env);
      return jsonResponse({ ok: true, maintenance: state.maintenance });
    }

    if (request.method === "GET" && route === "cooldown") {
      const url = new URL(request.url);
      const userKey = String(url.searchParams.get("user") || "").trim().toLowerCase();
      const state = await loadStateDoc(env);
      const until = Number(state.cooldowns[userKey] || 0);
      const remainingMs = Math.max(0, until - Date.now());
      return jsonResponse({ ok: true, remainingMs, until });
    }

    if (request.method === "GET" && route === "queue") {
      const state = await loadStateDoc(env);
      return jsonResponse({ ok: true, queue: state.queue });
    }

    if (request.method === "GET" && route === "feed") {
      if (!isStreamerAuthorized(request, env)) {
        return jsonResponse({ error: "No autorizado para el Feed." }, 401);
      }
      const state = await loadStateDoc(env);
      return jsonResponse({
        ok: true,
        queue: state.queue,
        history: state.history,
        maintenance: state.maintenance,
      });
    }

    if (request.method === "GET" && route.startsWith("videos/")) {
      return await handleVideoProxy(request, env, route);
    }

    return jsonResponse({ error: "Ruta no encontrada." }, 404);
  } catch (err) {
    return jsonResponse(
      { error: err instanceof Error ? err.message : "Error interno del servidor." },
      500
    );
  }
}
