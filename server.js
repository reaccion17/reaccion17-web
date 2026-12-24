const express = require('express');
const multer = require('multer');
const path = require('path');
const fs = require('fs');
const crypto = require('crypto');

const app = express();
const PORT = process.env.PORT || 3000;

const PUBLIC_DIR = path.join(__dirname, 'public');
const UPLOADS_DIR = path.join(__dirname, 'uploads');
const DATA_FILE = path.join(__dirname, 'reaccion17-state.json');

fs.mkdirSync(PUBLIC_DIR, { recursive: true });
fs.mkdirSync(UPLOADS_DIR, { recursive: true });

const DEFAULT_MAINTENANCE_MESSAGE =
  'La recepción de videos está pausada temporalmente. Vuelve a intentarlo más tarde.';

const SUPABASE_URL = (process.env.SUPABASE_URL || '').replace(/\/+$/, '');
const SUPABASE_KEY =
  process.env.SUPABASE_SERVICE_ROLE_KEY || process.env.SUPABASE_ANON_KEY || '';
const SUPABASE_BUCKET = process.env.SUPABASE_BUCKET || 'reaccion17-videos';
const SUPABASE_USERS_PATH = 'state/users.json';
const SUPABASE_STATE_PATH = 'state/state.json';

const DIVISIONAL_RANKS = [
  'Casualin',
  'Bronce',
  'Plata',
  'Oro',
  'Platino',
  'Diamante',
  'Veterano',
  'Clip Maestro'
];
const ROMAN_DIVISIONS = ['I', 'II', 'III'];
const POINTS_PER_DIVISION = 50;
const POINTS_PER_RANK = POINTS_PER_DIVISION * ROMAN_DIVISIONS.length;
const ESTRELLATO_THRESHOLD = DIVISIONAL_RANKS.length * POINTS_PER_RANK;
const EXCLUSIVE_MAX_USER = 'denora17';

const MIN_TEST_RATING = -100;
const MAX_TEST_RATING = 300;

const RANK_EMBLEMS = {
  casualinI: '/ranks/casualinI.png',
  casualinII: '/ranks/casualinII.png',
  casualinIII: '/ranks/casualinIII.png',
  bronceI: '/ranks/bronceI.png',
  bronceII: '/ranks/bronceII.png',
  bronceIII: '/ranks/bronceIII.png',
  plataI: '/ranks/plataI.png',
  plataII: '/ranks/plataII.png',
  plataIII: '/ranks/plataIII.png',
  oroI: '/ranks/oroI.png',
  oroII: '/ranks/oroII.png',
  oroIII: '/ranks/oroIII.png',
  platinoI: '/ranks/platinoI.png',
  platinoII: '/ranks/platinoII.png',
  platinoIII: '/ranks/platinoIII.png',
  diamanteI: '/ranks/diamanteI.jpg',
  diamanteII: '/ranks/diamanteII.jpg',
  diamanteIII: '/ranks/diamanteIII.jpg',
  veteranoI: '/ranks/veteranoI.png',
  veteranoII: '/ranks/veteranoII.png',
  veteranoIII: '/ranks/veteranoIII.png',
  clipmaestroI: '/ranks/clipmasterI.png',
  clipmaestroII: '/ranks/clipmasterII.jpg',
  clipmaestroIII: '/ranks/clipmasterIII.jpg',
  estrellato: '/ranks/estrellato.jpg',
  maximo17: '/ranks/Maximo17.jpg'
};

function isSupabaseEnabled() {
  return Boolean(SUPABASE_URL && SUPABASE_KEY);
}

function getSupabaseObjectUrl(objectPath) {
  const encodedPath = objectPath
    .split('/')
    .map(segment => encodeURIComponent(segment))
    .join('/');
  return `${SUPABASE_URL}/storage/v1/object/${encodeURIComponent(SUPABASE_BUCKET)}/${encodedPath}`;
}

function getSupabasePublicUrl(objectPath) {
  return getSupabaseObjectUrl(objectPath).replace('/storage/v1/object/', '/storage/v1/object/public/');
}

async function uploadVideoToSupabase(objectPath, buffer, mimeType) {
  if (!isSupabaseEnabled()) {
    throw new Error('Supabase no está configurado en variables de entorno.');
  }

  const url = getSupabaseObjectUrl(objectPath);
  const resp = await fetch(url, {
    method: 'POST',
    headers: {
      Authorization: `Bearer ${SUPABASE_KEY}`,
      apikey: SUPABASE_KEY,
      'Content-Type': mimeType || 'video/mp4',
      'x-upsert': 'true'
    },
    body: buffer
  });

  if (!resp.ok) {
    const errText = await resp.text().catch(() => '');
    throw new Error(`Error subiendo video a Supabase (HTTP ${resp.status}): ${errText}`);
  }
  return true;
}

async function deleteVideoFromSupabase(objectPath) {
  if (!isSupabaseEnabled() || !objectPath) return false;

  try {
    const url = getSupabaseObjectUrl(objectPath);
    const resp = await fetch(url, {
      method: 'DELETE',
      headers: {
        Authorization: `Bearer ${SUPABASE_KEY}`,
        apikey: SUPABASE_KEY
      }
    });
    return resp.ok || resp.status === 404;
  } catch (err) {
    console.error(`Error eliminando ${objectPath} de Supabase:`, err);
    return false;
  }
}

async function fetchJsonFromSupabase(objectPath) {
  if (!isSupabaseEnabled()) return null;

  try {
    const url = getSupabaseObjectUrl(objectPath);
    const resp = await fetch(url, {
      method: 'GET',
      headers: {
        Authorization: `Bearer ${SUPABASE_KEY}`,
        apikey: SUPABASE_KEY
      }
    });

    if (resp.status === 400 || resp.status === 404) {
      return null;
    }
    if (!resp.ok) {
      throw new Error(`HTTP ${resp.status}`);
    }

    return await resp.json();
  } catch (err) {
    console.error(`Error cargando ${objectPath} desde Supabase:`, err);
    return null;
  }
}

async function saveJsonToSupabase(objectPath, data) {
  if (!isSupabaseEnabled()) return false;

  try {
    const url = getSupabaseObjectUrl(objectPath);
    const body = JSON.stringify(data, null, 2);

    let resp = await fetch(url, {
      method: 'PUT',
      headers: {
        Authorization: `Bearer ${SUPABASE_KEY}`,
        apikey: SUPABASE_KEY,
        'Content-Type': 'application/json',
        'x-upsert': 'true'
      },
      body
    });

    if (!resp.ok) {
      resp = await fetch(url, {
        method: 'POST',
        headers: {
          Authorization: `Bearer ${SUPABASE_KEY}`,
          apikey: SUPABASE_KEY,
          'Content-Type': 'application/json',
          'x-upsert': 'true'
        },
        body
      });
    }

    if (!resp.ok) {
      throw new Error(`HTTP ${resp.status}`);
    }
    return true;
  } catch (err) {
    console.error(`Error guardando ${objectPath} en Supabase:`, err);
    return false;
  }
}

function normalizeUser(name) {
  return String(name || '').trim().replace(/^@+/, '').toLowerCase();
}

function formatDisplayUser(name) {
  const clean = String(name || '').trim().replace(/^@+/, '');
  return clean ? `@${clean}` : '@Anónimo';
}

function clampPoints(rawScore) {
  const num = Number(rawScore);
  if (!Number.isFinite(num) || num <= 0) return 0;
  return Math.round(num);
}

function computeRankInfo(rawUser, rawScore) {
  const key = normalizeUser(rawUser);
  const points = clampPoints(rawScore);

  if (key === EXCLUSIVE_MAX_USER) {
    return {
      key,
      rankName: 'Maximo17',
      division: null,
      label: 'Maximo17',
      sublabel: 'RANGO EXCLUSIVO · DENORA17',
      emblem: RANK_EMBLEMS.maximo17,
      isExclusive: true,
      isMaxRank: true,
      points
    };
  }

  if (points >= ESTRELLATO_THRESHOLD) {
    return {
      key,
      rankName: 'Estrellato',
      division: null,
      label: 'Estrellato',
      sublabel: 'RANGO MÁXIMO · SIN DIVISIONES',
      emblem: RANK_EMBLEMS.estrellato,
      isExclusive: false,
      isMaxRank: true,
      points
    };
  }

  const rankIndex = Math.min(
    DIVISIONAL_RANKS.length - 1,
    Math.floor(points / POINTS_PER_RANK)
  );
  const pointsInsideRank = points - rankIndex * POINTS_PER_RANK;
  const divIndex = Math.min(
    ROMAN_DIVISIONS.length - 1,
    Math.floor(pointsInsideRank / POINTS_PER_DIVISION)
  );
  const rankName = DIVISIONAL_RANKS[rankIndex];
  const division = ROMAN_DIVISIONS[divIndex];
  const slugBase = rankName.toLowerCase().replace(/\s+/g, '');
  const emblemKey = `${slugBase}${division}`;

  return {
    key,
    rankName,
    division,
    label: `${rankName} ${division}`,
    sublabel: `${rankName.toUpperCase()} · DIVISIÓN ${division}`,
    emblem: RANK_EMBLEMS[emblemKey] || RANK_EMBLEMS.casualinI,
    isExclusive: false,
    isMaxRank: false,
    points
  };
}

function hashPassword(password, salt = crypto.randomBytes(16).toString('hex')) {
  const derived = crypto.scryptSync(String(password), salt, 64).toString('hex');
  return `${salt}:${derived}`;
}

function verifyPassword(password, storedHash) {
  if (!storedHash || typeof storedHash !== 'string' || !storedHash.includes(':')) {
    return false;
  }
  const [salt, expectedHex] = storedHash.split(':');
  const actualBuf = crypto.scryptSync(String(password), salt, 64);
  const expectedBuf = Buffer.from(expectedHex, 'hex');
  if (actualBuf.length !== expectedBuf.length) return false;
  return crypto.timingSafeEqual(actualBuf, expectedBuf);
}

function sanitizeThumb(rawThumb) {
  if (typeof rawThumb !== 'string') return '';
  const trimmed = rawThumb.trim();
  if (
    !trimmed.startsWith('data:image/jpeg;base64,') &&
    !trimmed.startsWith('data:image/png;base64,') &&
    !trimmed.startsWith('data:image/webp;base64,')
  ) {
    return '';
  }
  if (trimmed.length > 140000) return '';
  return trimmed;
}

function sanitizeLeaderboardEntry(k, entry) {
  if (!entry || typeof entry !== 'object') return null;
  const key = normalizeUser(entry.key || k || entry.displayName);
  if (!key) return null;
  const totalScore = clampPoints(entry.totalScore);
  const rankInfo = computeRankInfo(key, totalScore);
  return {
    key,
    displayName: formatDisplayUser(entry.displayName || key),
    totalScore,
    ratingsCount: Number(entry.ratingsCount) || 0,
    submissionsCount: Number(entry.submissionsCount) || 0,
    lastRating: Number.isFinite(Number(entry.lastRating)) ? Number(entry.lastRating) : null,
    updatedAt: Number(entry.updatedAt) || 0,
    rank: rankInfo
  };
}

function parseLeaderboardFromRaw(raw) {
  const map = new Map();

  if (Array.isArray(raw?.leaderboardByUser)) {
    raw.leaderboardByUser.forEach(([k, entry]) => {
      const clean = sanitizeLeaderboardEntry(k, entry);
      if (clean) map.set(clean.key, clean);
    });
  }

  if (Array.isArray(raw?.leaderboard)) {
    raw.leaderboard.forEach(entry => {
      const clean = sanitizeLeaderboardEntry(entry?.key, entry);
      if (clean) map.set(clean.key, clean);
    });
  }

  return Array.from(map.values());
}

function parseLastUploadFromRaw(raw) {
  const obj = {};
  if (Array.isArray(raw?.lastUploadByUser)) {
    raw.lastUploadByUser.forEach(([k, ts]) => {
      const key = normalizeUser(k);
      if (key && Number.isFinite(Number(ts))) {
        obj[key] = Number(ts);
      }
    });
  } else if (raw?.lastUploadByUser && typeof raw.lastUploadByUser === 'object') {
    Object.entries(raw.lastUploadByUser).forEach(([k, ts]) => {
      const key = normalizeUser(k);
      if (key && Number.isFinite(Number(ts))) {
        obj[key] = Number(ts);
      }
    });
  }
  return obj;
}

function parseUsersFromRaw(raw) {
  const map = new Map();
  const list = Array.isArray(raw) ? raw : Array.isArray(raw?.users) ? raw.users : [];
  list.forEach(u => {
    if (!u || typeof u !== 'object') return;
    const key = normalizeUser(u.key || u.username);
    const username = String(u.username || '').trim().replace(/^@+/, '');
    if (!key || !username || !u.passwordHash) return;
    map.set(key, {
      key,
      username,
      passwordHash: String(u.passwordHash),
      createdAt: Number(u.createdAt) || Date.now()
    });
  });
  return Array.from(map.values());
}

function sanitizeQueueItem(item) {
  if (!item || typeof item !== 'object') return null;
  return {
    ...item,
    thumb: sanitizeThumb(item.thumb)
  };
}

function createDefaultState() {
  return {
    items: [],
    cooldown: {
      enabled: true,
      minutes: 120
    },
    maintenance: {
      enabled: false,
      message: DEFAULT_MAINTENANCE_MESSAGE
    },
    users: [],
    leaderboard: [],
    ratingHistory: [],
    lastUploadByUser: {}
  };
}

function normalizeStateObject(raw) {
  const base = createDefaultState();
  const rawQueue = Array.isArray(raw?.items)
    ? raw.items
    : Array.isArray(raw?.queueItems)
    ? raw.queueItems
    : [];
  const queueList = rawQueue.map(sanitizeQueueItem).filter(Boolean);
  const cdSource = raw?.cooldown || raw?.cooldownSettings || {};
  const mins = Number(cdSource?.minutes);

  return {
    items: queueList,
    cooldown: {
      enabled: typeof cdSource?.enabled === 'boolean' ? cdSource.enabled : base.cooldown.enabled,
      minutes: Number.isFinite(mins) && mins > 0 ? Math.round(mins) : base.cooldown.minutes
    },
    maintenance: {
      enabled: Boolean(raw?.maintenance?.enabled),
      message: String(raw?.maintenance?.message || '').trim() || DEFAULT_MAINTENANCE_MESSAGE
    },
    users: parseUsersFromRaw(raw),
    leaderboard: parseLeaderboardFromRaw(raw),
    ratingHistory: Array.isArray(raw?.ratingHistory) ? raw.ratingHistory : [],
    lastUploadByUser: parseLastUploadFromRaw(raw)
  };
}

function loadState() {
  try {
    if (!fs.existsSync(DATA_FILE)) {
      const initial = createDefaultState();
      fs.writeFileSync(DATA_FILE, JSON.stringify(initial, null, 2));
      return initial;
    }
    const raw = JSON.parse(fs.readFileSync(DATA_FILE, 'utf8'));
    return normalizeStateObject(raw);
  } catch {
    return createDefaultState();
  }
}

let state = loadState();

function sortLeaderboard() {
  state.leaderboard = state.leaderboard.map(entry => {
    const cleanScore = clampPoints(entry.totalScore);
    return {
      ...entry,
      totalScore: cleanScore,
      rank: computeRankInfo(entry.key || entry.displayName, cleanScore)
    };
  });

  state.leaderboard.sort((a, b) => {
    const scoreDiff = (Number(b.totalScore) || 0) - (Number(a.totalScore) || 0);
    if (scoreDiff !== 0) return scoreDiff;
    const ratingsDiff = (Number(b.ratingsCount) || 0) - (Number(a.ratingsCount) || 0);
    if (ratingsDiff !== 0) return ratingsDiff;
    const subsDiff = (Number(b.submissionsCount) || 0) - (Number(a.submissionsCount) || 0);
    if (subsDiff !== 0) return subsDiff;
    return String(a.displayName || '').localeCompare(String(b.displayName || ''));
  });
}

sortLeaderboard();

function buildStatePayload() {
  const cleanItems = state.items.map(sanitizeQueueItem).filter(Boolean);
  return {
    items: cleanItems,
    queueItems: cleanItems,
    cooldown: state.cooldown,
    cooldownSettings: state.cooldown,
    maintenance: state.maintenance,
    leaderboard: state.leaderboard,
    leaderboardByUser: state.leaderboard.map(entry => [entry.key, entry]),
    ratingHistory: state.ratingHistory,
    lastUploadByUser: state.lastUploadByUser
  };
}

function writeLocalStateAtomic() {
  const payload = {
    ...buildStatePayload(),
    users: state.users
  };
  const tempFile = `${DATA_FILE}.${process.pid}.tmp`;
  fs.writeFileSync(tempFile, JSON.stringify(payload, null, 2));
  fs.renameSync(tempFile, DATA_FILE);
}

async function saveState(syncCloud = true) {
  try {
    sortLeaderboard();
    writeLocalStateAtomic();

    if (syncCloud && isSupabaseEnabled()) {
      const ok = await saveJsonToSupabase(SUPABASE_STATE_PATH, buildStatePayload());
      if (!ok) {
        console.warn('[saveState] No se pudo sincronizar state.json con Supabase; se conservó en disco local.');
      }
    }
  } catch (err) {
    console.error('Error guardando estado:', err);
  }
}

async function syncStateFromSupabase() {
  if (!isSupabaseEnabled()) return;

  const cloudState = await fetchJsonFromSupabase(SUPABASE_STATE_PATH);
  if (cloudState && typeof cloudState === 'object') {
    const parsed = normalizeStateObject(cloudState);
    if (parsed.leaderboard.length > 0) {
      state.leaderboard = parsed.leaderboard;
    }
    if (parsed.ratingHistory.length > 0) {
      state.ratingHistory = parsed.ratingHistory;
    }
    if (parsed.items.length > 0 || state.items.length === 0) {
      state.items = parsed.items;
    }
    if (Object.keys(parsed.lastUploadByUser).length > 0) {
      state.lastUploadByUser = { ...state.lastUploadByUser, ...parsed.lastUploadByUser };
    }
    if (cloudState.cooldown || cloudState.cooldownSettings) {
      state.cooldown = parsed.cooldown;
    }
    if (cloudState.maintenance) {
      state.maintenance = parsed.maintenance;
    }
    sortLeaderboard();
    await saveState(false);
    if (parsed.leaderboard.length === 0 && state.leaderboard.length > 0) {
      await saveJsonToSupabase(SUPABASE_STATE_PATH, buildStatePayload());
    }
  } else if (
    state.leaderboard.length > 0 ||
    state.ratingHistory.length > 0 ||
    state.items.length > 0
  ) {
    await saveJsonToSupabase(SUPABASE_STATE_PATH, buildStatePayload());
  }

  const cloudUsers = await fetchJsonFromSupabase(SUPABASE_USERS_PATH);
  if (Array.isArray(cloudUsers) || Array.isArray(cloudUsers?.users)) {
    const parsedUsers = parseUsersFromRaw(cloudUsers);
    if (parsedUsers.length > 0) {
      state.users = parsedUsers;
      await saveState(false);
    } else if (state.users.length > 0) {
      await saveJsonToSupabase(SUPABASE_USERS_PATH, state.users);
    }
  }
}

function upsertLeaderboardSubmission(rawUser) {
  const key = normalizeUser(rawUser) || 'anonimo';
  const displayName = formatDisplayUser(rawUser);
  let entry = state.leaderboard.find(item => normalizeUser(item.key || item.displayName) === key);

  if (!entry) {
    entry = {
      key,
      displayName,
      totalScore: 0,
      ratingsCount: 0,
      submissionsCount: 0,
      lastRating: null,
      updatedAt: Date.now(),
      rank: computeRankInfo(key, 0)
    };
    state.leaderboard.push(entry);
  }

  entry.displayName = displayName;
  entry.submissionsCount = (Number(entry.submissionsCount) || 0) + 1;
  entry.updatedAt = Date.now();
  sortLeaderboard();
}

function decrementLeaderboardSubmission(rawUser) {
  const key = normalizeUser(rawUser);
  if (!key) return;

  state.leaderboard = state.leaderboard
    .map(entry => {
      if (normalizeUser(entry.key || entry.displayName) !== key) return entry;
      const nextSubs = Math.max(0, (Number(entry.submissionsCount) || 0) - 1);
      return { ...entry, submissionsCount: nextSubs, updatedAt: Date.now() };
    })
    .filter(entry => {
      const subs = Number(entry.submissionsCount) || 0;
      const score = clampPoints(entry.totalScore);
      const count = Number(entry.ratingsCount) || 0;
      return subs > 0 || score > 0 || count > 0;
    });

  sortLeaderboard();
}

function upsertLeaderboardRating(rawUser, rating) {
  const key = normalizeUser(rawUser) || 'anonimo';
  const displayName = formatDisplayUser(rawUser);
  let entry = state.leaderboard.find(item => normalizeUser(item.key || item.displayName) === key);

  if (!entry) {
    entry = {
      key,
      displayName,
      totalScore: 0,
      ratingsCount: 0,
      submissionsCount: 1,
      lastRating: null,
      updatedAt: Date.now(),
      rank: computeRankInfo(key, 0)
    };
    state.leaderboard.push(entry);
  }

  const nextScore = clampPoints((Number(entry.totalScore) || 0) + rating);
  entry.displayName = displayName;
  entry.totalScore = nextScore;
  entry.ratingsCount = (Number(entry.ratingsCount) || 0) + 1;
  entry.lastRating = rating;
  entry.updatedAt = Date.now();
  entry.rank = computeRankInfo(key, nextScore);
  sortLeaderboard();
}

const upload = multer({
  storage: multer.memoryStorage(),
  limits: { fileSize: 200 * 1024 * 1024 }
});

app.use(express.json());
app.use(express.static(PUBLIC_DIR));

app.post('/api/auth/register', async (req, res) => {
  const rawUsername = String(req.body?.username || '').trim().replace(/^@+/, '');
  const password = String(req.body?.password || '');
  const key = normalizeUser(rawUsername);

  if (!rawUsername || rawUsername.length < 2 || rawUsername.length > 24) {
    return res.status(400).json({ message: 'El nombre de usuario debe tener entre 2 y 24 caracteres.' });
  }
  if (password.length < 4) {
    return res.status(400).json({ message: 'La contraseña debe tener al menos 4 caracteres.' });
  }

  const latestUsersRaw = await fetchJsonFromSupabase(SUPABASE_USERS_PATH);
  const latestUsers = latestUsersRaw ? parseUsersFromRaw(latestUsersRaw) : null;
  if (Array.isArray(latestUsers) && latestUsers.length > 0) {
    state.users = latestUsers;
  }

  const exists = state.users.some(u => u.key === key);
  if (exists) {
    return res.status(409).json({ message: 'Ese nombre de usuario ya está registrado. Inicia sesión.' });
  }

  const newUser = {
    key,
    username: rawUsername,
    passwordHash: hashPassword(password),
    createdAt: Date.now()
  };

  state.users.push(newUser);
  await saveState(false);
  await saveJsonToSupabase(SUPABASE_USERS_PATH, state.users);

  return res.status(201).json({
    ok: true,
    username: newUser.username,
    message: 'Cuenta registrada. Ahora inicia sesión.'
  });
});

app.post('/api/auth/login', async (req, res) => {
  const rawUsername = String(req.body?.username || '').trim().replace(/^@+/, '');
  const password = String(req.body?.password || '');
  const key = normalizeUser(rawUsername);

  if (!key || !password) {
    return res.status(400).json({ message: 'Ingresa tu usuario y contraseña.' });
  }

  const latestUsersRaw = await fetchJsonFromSupabase(SUPABASE_USERS_PATH);
  const latestUsers = latestUsersRaw ? parseUsersFromRaw(latestUsersRaw) : null;
  if (Array.isArray(latestUsers) && latestUsers.length > 0) {
    state.users = latestUsers;
    await saveState(false);
  }

  const found = state.users.find(u => u.key === key);
  if (!found || !verifyPassword(password, found.passwordHash)) {
    return res.status(401).json({ message: 'Usuario o contraseña incorrectos.' });
  }

  return res.json({
    ok: true,
    username: found.username
  });
});

app.get('/api/settings/maintenance', (req, res) => {
  res.json(state.maintenance);
});

app.put('/api/settings/maintenance', async (req, res) => {
  const enabled = Boolean(req.body?.enabled);
  const customMsg = typeof req.body?.message === 'string' ? req.body.message.trim() : '';
  state.maintenance = {
    enabled,
    message: customMsg || DEFAULT_MAINTENANCE_MESSAGE
  };
  await saveState();
  res.json(state.maintenance);
});

app.get('/api/settings/cooldown', (req, res) => {
  res.json(state.cooldown);
});

app.put('/api/settings/cooldown', async (req, res) => {
  const enabled = Boolean(req.body?.enabled);
  const mins = Number(req.body?.minutes);
  state.cooldown = {
    enabled,
    minutes: Number.isFinite(mins) && mins > 0 ? Math.min(10080, Math.round(mins)) : 120
  };
  await saveState();
  res.json(state.cooldown);
});

app.get('/api/queue', (req, res) => {
  const items = state.items.map(item => ({
    ...sanitizeQueueItem(item),
    streamUrl: `/api/queue/${encodeURIComponent(item.id)}/stream`
  }));
  res.json({
    items,
    maintenance: state.maintenance,
    leaderboard: state.leaderboard
  });
});

app.post('/api/queue', upload.single('file'), async (req, res) => {
  if (state.maintenance.enabled) {
    return res.status(503).json({
      maintenance: true,
      message: state.maintenance.message
    });
  }

  const user = String(req.body?.user || '').trim().replace(/^@+/, '');

  if (!user || !req.file || !req.file.buffer) {
    return res.status(400).json({ message: 'Falta usuario o archivo de video.' });
  }

  const userKey = normalizeUser(user);
  if (state.cooldown.enabled && userKey) {
    const lastMs = Number(state.lastUploadByUser[userKey] || 0);
    const totalMs = (Number(state.cooldown.minutes) || 120) * 60 * 1000;
    const elapsed = Date.now() - lastMs;
    if (lastMs > 0 && elapsed < totalMs) {
      const remainingMs = totalMs - elapsed;
      return res.status(429).json({
        message: '⏳ Cooldown activo: espera antes de volver a enviar.',
        remainingMs
      });
    }
  }

  const ext = path.extname(req.file.originalname || '').toLowerCase() || '.mp4';
  const safeBase = path
    .basename(req.file.originalname || 'video', ext)
    .replace(/[^a-zA-Z0-9_-]/g, '_')
    .slice(0, 40);
  const storedFile = `${Date.now()}_${Math.random().toString(36).slice(2, 8)}_${safeBase}${ext}`;
  const storagePath = `uploads/${storedFile}`;

  try {
    if (isSupabaseEnabled()) {
      await uploadVideoToSupabase(storagePath, req.file.buffer, req.file.mimetype);
    } else {
      fs.writeFileSync(path.join(UPLOADS_DIR, storedFile), req.file.buffer);
    }
  } catch (err) {
    console.error('Error guardando video:', err);
    return res.status(500).json({ message: 'No se pudo subir el video a Supabase Storage.' });
  }

  const cleanThumb = sanitizeThumb(req.body?.thumb);

  const newItem = {
    id: `vid_${Date.now()}_${Math.random().toString(36).slice(2, 7)}`,
    user,
    fileName: req.file.originalname || storedFile,
    storedFile,
    storagePath: isSupabaseEnabled() ? storagePath : '',
    thumb: cleanThumb,
    createdAt: Date.now()
  };

  state.items.push(newItem);
  state.items.sort((a, b) => (a.createdAt || 0) - (b.createdAt || 0));

  if (userKey) {
    state.lastUploadByUser[userKey] = Date.now();
  }
  upsertLeaderboardSubmission(user);
  await saveState();

  res.status(201).json({
    ...newItem,
    streamUrl: `/api/queue/${encodeURIComponent(newItem.id)}/stream`
  });
});

app.get('/api/queue/:id/stream', (req, res) => {
  const item = state.items.find(v => v.id === req.params.id);
  if (!item) {
    return res.status(404).send('Video no encontrado');
  }

  if (item.storagePath && isSupabaseEnabled()) {
    return res.redirect(getSupabasePublicUrl(item.storagePath));
  }

  if (!item.storedFile) {
    return res.status(404).send('Archivo no disponible');
  }

  const filePath = path.join(UPLOADS_DIR, path.basename(item.storedFile));
  if (!fs.existsSync(filePath)) {
    return res.status(404).send('Archivo no disponible');
  }
  res.sendFile(filePath);
});

app.post('/api/queue/:id/rate', async (req, res) => {
  const rating = Number(req.body?.rating);
  const idx = state.items.findIndex(v => v.id === req.params.id);
  const itemUser = idx !== -1 ? state.items[idx].user : req.body?.user;

  if (
    Number.isFinite(rating) &&
    rating >= MIN_TEST_RATING &&
    rating <= MAX_TEST_RATING &&
    itemUser
  ) {
    const cleanRating = Math.round(rating);
    upsertLeaderboardRating(itemUser, cleanRating);
    state.ratingHistory.push({
      eventId: `evt_${Date.now()}_${Math.random().toString(36).slice(2, 6)}`,
      key: normalizeUser(itemUser),
      displayName: formatDisplayUser(itemUser),
      rating: cleanRating,
      videoId: req.params.id,
      fileName: idx !== -1 ? state.items[idx].fileName : '',
      createdAt: Date.now()
    });
  }

  if (req.body?.removeAfterRate !== false && idx !== -1) {
    const [removed] = state.items.splice(idx, 1);
    if (removed?.storagePath) {
      await deleteVideoFromSupabase(removed.storagePath);
    }
    if (removed?.storedFile) {
      const filePath = path.join(UPLOADS_DIR, path.basename(removed.storedFile));
      if (fs.existsSync(filePath)) {
        fs.unlink(filePath, () => {});
      }
    }
  }

  await saveState();
  res.json({ leaderboard: state.leaderboard });
});

app.delete('/api/queue/:id', async (req, res) => {
  const idx = state.items.findIndex(v => v.id === req.params.id);
  if (idx === -1) {
    return res.json({ ok: true, leaderboard: state.leaderboard });
  }

  const targetItem = state.items[idx];
  const requestedUser = normalizeUser(req.query?.user || req.body?.user);
  const isOwnerCancel = Boolean(requestedUser);

  if (isOwnerCancel && normalizeUser(targetItem.user) !== requestedUser) {
    return res.status(403).json({ message: 'Solo puedes quitar tus propios videos de la cola.' });
  }

  const [removed] = state.items.splice(idx, 1);
  if (removed?.storagePath) {
    await deleteVideoFromSupabase(removed.storagePath);
  }
  if (removed?.storedFile) {
    const filePath = path.join(UPLOADS_DIR, path.basename(removed.storedFile));
    if (fs.existsSync(filePath)) {
      fs.unlink(filePath, () => {});
    }
  }

  if (isOwnerCancel && removed?.user) {
    decrementLeaderboardSubmission(removed.user);
  }

  await saveState();
  res.json({ ok: true, leaderboard: state.leaderboard });
});

app.post('/api/leaderboard/videos/remove', async (req, res) => {
  const key = normalizeUser(req.body?.key || req.body?.user);
  const amount = Math.max(1, Number(req.body?.amount) || 1);
  if (key) {
    state.leaderboard = state.leaderboard
      .map(entry => {
        if (normalizeUser(entry.key || entry.displayName) !== key) return entry;
        const nextSubs = Math.max(0, (Number(entry.submissionsCount) || 0) - amount);
        return { ...entry, submissionsCount: nextSubs };
      })
      .filter(entry => {
        const subs = Number(entry.submissionsCount) || 0;
        const score = clampPoints(entry.totalScore);
        const count = Number(entry.ratingsCount) || 0;
        return subs > 0 || score > 0 || count > 0;
      });
    sortLeaderboard();
    await saveState();
  }
  res.json({ leaderboard: state.leaderboard });
});

app.post('/api/leaderboard/remove', async (req, res) => {
  const key = normalizeUser(req.body?.key || req.body?.user);
  if (key) {
    state.leaderboard = state.leaderboard.filter(
      entry => normalizeUser(entry.key || entry.displayName) !== key
    );
    delete state.lastUploadByUser[key];
    await saveState();
  }
  res.json({ leaderboard: state.leaderboard });
});

app.listen(PORT, async () => {
  console.log(`Reaccion17 corriendo en http://localhost:${PORT}`);
  await syncStateFromSupabase();
});