const express = require('express');
const multer = require('multer');
const path = require('path');
const fs = require('fs');

const app = express();
const PORT = process.env.PORT || 3000;

const PUBLIC_DIR = path.join(__dirname, 'public');
const UPLOADS_DIR = path.join(__dirname, 'uploads');
const DATA_FILE = path.join(__dirname, 'reaccion17-state.json');

fs.mkdirSync(PUBLIC_DIR, { recursive: true });
fs.mkdirSync(UPLOADS_DIR, { recursive: true });

const DEFAULT_MAINTENANCE_MESSAGE =
  'La recepción de videos está pausada temporalmente. Vuelve a intentarlo más tarde.';

function normalizeUser(name) {
  return String(name || '').trim().replace(/^@+/, '').toLowerCase();
}

function formatDisplayUser(name) {
  const clean = String(name || '').trim().replace(/^@+/, '');
  return clean ? `@${clean}` : '@Anónimo';
}

function getRequestSessionToken(req) {
  const fromBody = typeof req.body?.sessionToken === 'string' ? req.body.sessionToken.trim() : '';
  const fromQuery = typeof req.query?.sessionToken === 'string' ? req.query.sessionToken.trim() : '';
  const fromHeader = typeof req.headers['x-viewer-session'] === 'string'
    ? String(req.headers['x-viewer-session']).trim()
    : '';
  return (fromBody || fromHeader || fromQuery || '').slice(0, 128);
}

function parseLeaderboardFromRaw(raw) {
  const map = new Map();

  // Formato antiguo: "leaderboardByUser": [["key", { ... }]]
  if (Array.isArray(raw?.leaderboardByUser)) {
    raw.leaderboardByUser.forEach(([k, entry]) => {
      if (!entry || typeof entry !== 'object') return;
      const key = normalizeUser(entry.key || k || entry.displayName);
      if (!key) return;
      map.set(key, {
        key,
        displayName: formatDisplayUser(entry.displayName || key),
        totalScore: Number(entry.totalScore) || 0,
        ratingsCount: Number(entry.ratingsCount) || 0,
        submissionsCount: Number(entry.submissionsCount) || 0,
        lastRating: Number.isFinite(Number(entry.lastRating)) ? Number(entry.lastRating) : null,
        updatedAt: Number(entry.updatedAt) || 0
      });
    });
  }

  // Formato nuevo/directo: "leaderboard": [ { ... } ]
  if (Array.isArray(raw?.leaderboard)) {
    raw.leaderboard.forEach(entry => {
      if (!entry || typeof entry !== 'object') return;
      const key = normalizeUser(entry.key || entry.displayName);
      if (!key) return;
      map.set(key, {
        key,
        displayName: formatDisplayUser(entry.displayName || key),
        totalScore: Number(entry.totalScore) || 0,
        ratingsCount: Number(entry.ratingsCount) || 0,
        submissionsCount: Number(entry.submissionsCount) || 0,
        lastRating: Number.isFinite(Number(entry.lastRating)) ? Number(entry.lastRating) : null,
        updatedAt: Number(entry.updatedAt) || 0
      });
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

function parseViewerSessionsFromRaw(raw) {
  const obj = {};
  if (raw?.viewerSessions && typeof raw.viewerSessions === 'object') {
    Object.entries(raw.viewerSessions).forEach(([k, val]) => {
      const key = normalizeUser(k);
      if (!key || !val || typeof val !== 'object') return;
      const token = String(val.sessionToken || '').trim();
      if (!token) return;
      obj[key] = {
        sessionToken: token,
        displayName: formatDisplayUser(val.displayName || key),
        claimedAt: Number(val.claimedAt) || Date.now(),
        lastSeenAt: Number(val.lastSeenAt) || Date.now()
      };
    });
  }
  return obj;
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
    leaderboard: [],
    ratingHistory: [],
    lastUploadByUser: {},
    viewerSessions: {}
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
    const base = createDefaultState();
    const queueList = Array.isArray(raw?.items)
      ? raw.items
      : Array.isArray(raw?.queueItems)
      ? raw.queueItems
      : [];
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
      leaderboard: parseLeaderboardFromRaw(raw),
      ratingHistory: Array.isArray(raw?.ratingHistory) ? raw.ratingHistory : [],
      lastUploadByUser: parseLastUploadFromRaw(raw),
      viewerSessions: parseViewerSessionsFromRaw(raw)
    };
  } catch {
    return createDefaultState();
  }
}

let state = loadState();

function getPublicSessionOwnersMap() {
  const map = {};
  Object.entries(state.viewerSessions || {}).forEach(([key, entry]) => {
    if (key && entry?.sessionToken) {
      map[key] = entry.sessionToken;
    }
  });
  return map;
}

function validateOrClaimViewerSession(rawUser, sessionToken, { autoClaim = true } = {}) {
  const key = normalizeUser(rawUser);
  if (!key) {
    return { ok: false, status: 400, message: 'Nombre de usuario inválido.' };
  }
  if (!sessionToken) {
    return { ok: false, status: 400, message: 'Falta el identificador de sesión del espectador.' };
  }

  const existing = state.viewerSessions[key];
  if (existing && existing.sessionToken && existing.sessionToken !== sessionToken) {
    return {
      ok: false,
      status: 409,
      message: `⛔ El nombre ${formatDisplayUser(rawUser)} ya está reservado en otra sesión activa.`,
      ownerSession: existing.sessionToken
    };
  }

  if (existing && existing.sessionToken === sessionToken) {
    existing.lastSeenAt = Date.now();
    existing.displayName = formatDisplayUser(rawUser);
    return { ok: true, key, claimed: false };
  }

  if (autoClaim) {
    state.viewerSessions[key] = {
      sessionToken,
      displayName: formatDisplayUser(rawUser),
      claimedAt: Date.now(),
      lastSeenAt: Date.now()
    };
    return { ok: true, key, claimed: true };
  }

  return { ok: true, key, claimed: false };
}

function sortLeaderboard() {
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

function saveState() {
  try {
    const payload = {
      ...state,
      queueItems: state.items,
      cooldownSettings: state.cooldown,
      leaderboardByUser: state.leaderboard.map(entry => [entry.key, entry])
    };
    fs.writeFileSync(DATA_FILE, JSON.stringify(payload, null, 2));
  } catch (err) {
    console.error('Error guardando estado:', err);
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
      updatedAt: Date.now()
    };
    state.leaderboard.push(entry);
  }

  entry.displayName = displayName;
  entry.submissionsCount = (Number(entry.submissionsCount) || 0) + 1;
  entry.updatedAt = Date.now();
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
      updatedAt: Date.now()
    };
    state.leaderboard.push(entry);
  }

  entry.displayName = displayName;
  entry.totalScore = (Number(entry.totalScore) || 0) + rating;
  entry.ratingsCount = (Number(entry.ratingsCount) || 0) + 1;
  entry.lastRating = rating;
  entry.updatedAt = Date.now();
  sortLeaderboard();
}

const storage = multer.diskStorage({
  destination: (req, file, cb) => cb(null, UPLOADS_DIR),
  filename: (req, file, cb) => {
    const ext = path.extname(file.originalname || '').toLowerCase() || '.mp4';
    const safeBase = path
      .basename(file.originalname || 'video', ext)
      .replace(/[^a-zA-Z0-9_-]/g, '_')
      .slice(0, 40);
    cb(null, `${Date.now()}_${Math.random().toString(36).slice(2, 8)}_${safeBase}${ext}`);
  }
});

const upload = multer({
  storage,
  limits: { fileSize: 200 * 1024 * 1024 }
});

app.use(express.json());
app.use(express.static(PUBLIC_DIR));

app.post('/api/session/claim', (req, res) => {
  const rawUser = String(req.body?.user || req.body?.key || '').trim();
  const sessionToken = getRequestSessionToken(req);
  const result = validateOrClaimViewerSession(rawUser, sessionToken, { autoClaim: true });

  if (!result.ok) {
    return res.status(result.status || 409).json({
      ok: false,
      message: result.message,
      ownerSession: result.ownerSession,
      sessions: getPublicSessionOwnersMap()
    });
  }

  if (result.claimed) {
    saveState();
  }

  return res.json({
    ok: true,
    key: result.key,
    claimed: result.claimed,
    sessions: getPublicSessionOwnersMap()
  });
});

app.get('/api/settings/maintenance', (req, res) => {
  res.json(state.maintenance);
});

app.put('/api/settings/maintenance', (req, res) => {
  const enabled = Boolean(req.body?.enabled);
  const customMsg = typeof req.body?.message === 'string' ? req.body.message.trim() : '';
  state.maintenance = {
    enabled,
    message: customMsg || DEFAULT_MAINTENANCE_MESSAGE
  };
  saveState();
  res.json(state.maintenance);
});

app.get('/api/settings/cooldown', (req, res) => {
  res.json(state.cooldown);
});

app.put('/api/settings/cooldown', (req, res) => {
  const enabled = Boolean(req.body?.enabled);
  const mins = Number(req.body?.minutes);
  state.cooldown = {
    enabled,
    minutes: Number.isFinite(mins) && mins > 0 ? Math.min(10080, Math.round(mins)) : 120
  };
  saveState();
  res.json(state.cooldown);
});

app.get('/api/queue', (req, res) => {
  const items = state.items.map(item => ({
    ...item,
    streamUrl: `/api/queue/${encodeURIComponent(item.id)}/stream`
  }));
  res.json({
    items,
    maintenance: state.maintenance,
    leaderboard: state.leaderboard,
    sessions: getPublicSessionOwnersMap()
  });
});

app.post('/api/queue', upload.single('file'), (req, res) => {
  if (state.maintenance.enabled) {
    if (req.file?.path && fs.existsSync(req.file.path)) {
      fs.unlink(req.file.path, () => {});
    }
    return res.status(503).json({
      maintenance: true,
      message: state.maintenance.message
    });
  }

  const user = String(req.body?.user || '').trim().replace(/^@+/, '');
  const sessionToken = getRequestSessionToken(req);

  if (!user || !req.file) {
    if (req.file?.path && fs.existsSync(req.file.path)) {
      fs.unlink(req.file.path, () => {});
    }
    return res.status(400).json({ message: 'Falta usuario o archivo de video.' });
  }

  const sessionCheck = validateOrClaimViewerSession(user, sessionToken, { autoClaim: true });
  if (!sessionCheck.ok) {
    if (req.file?.path && fs.existsSync(req.file.path)) {
      fs.unlink(req.file.path, () => {});
    }
    return res.status(sessionCheck.status || 409).json({
      message: sessionCheck.message,
      ownerSession: sessionCheck.ownerSession,
      sessions: getPublicSessionOwnersMap()
    });
  }

  const userKey = normalizeUser(user);
  if (state.cooldown.enabled && userKey) {
    const lastMs = Number(state.lastUploadByUser[userKey] || 0);
    const totalMs = (Number(state.cooldown.minutes) || 120) * 60 * 1000;
    const elapsed = Date.now() - lastMs;
    if (lastMs > 0 && elapsed < totalMs) {
      const remainingMs = totalMs - elapsed;
      if (req.file?.path && fs.existsSync(req.file.path)) {
        fs.unlink(req.file.path, () => {});
      }
      return res.status(429).json({
        message: '⏳ Cooldown activo: espera antes de volver a enviar.',
        remainingMs
      });
    }
  }

  const newItem = {
    id: `vid_${Date.now()}_${Math.random().toString(36).slice(2, 7)}`,
    user,
    sessionToken,
    fileName: req.file.originalname || req.file.filename,
    storedFile: req.file.filename,
    createdAt: Date.now()
  };

  state.items.push(newItem);
  state.items.sort((a, b) => (a.createdAt || 0) - (b.createdAt || 0));

  if (userKey) {
    state.lastUploadByUser[userKey] = Date.now();
  }
  upsertLeaderboardSubmission(user);
  saveState();

  res.status(201).json({
    ...newItem,
    streamUrl: `/api/queue/${encodeURIComponent(newItem.id)}/stream`
  });
});

app.get('/api/queue/:id/stream', (req, res) => {
  const item = state.items.find(v => v.id === req.params.id);
  if (!item || !item.storedFile) {
    return res.status(404).send('Video no encontrado');
  }
  const filePath = path.join(UPLOADS_DIR, path.basename(item.storedFile));
  if (!fs.existsSync(filePath)) {
    return res.status(404).send('Archivo no disponible');
  }
  res.sendFile(filePath);
});

app.post('/api/queue/:id/rate', (req, res) => {
  const rating = Number(req.body?.rating);
  const idx = state.items.findIndex(v => v.id === req.params.id);
  const itemUser = idx !== -1 ? state.items[idx].user : req.body?.user;

  if (Number.isInteger(rating) && rating >= 1 && rating <= 10 && itemUser) {
    upsertLeaderboardRating(itemUser, rating);
    state.ratingHistory.push({
      eventId: `evt_${Date.now()}_${Math.random().toString(36).slice(2, 6)}`,
      key: normalizeUser(itemUser),
      displayName: formatDisplayUser(itemUser),
      rating,
      videoId: req.params.id,
      fileName: idx !== -1 ? state.items[idx].fileName : '',
      createdAt: Date.now()
    });
  }

  if (req.body?.removeAfterRate !== false && idx !== -1) {
    const [removed] = state.items.splice(idx, 1);
    if (removed?.storedFile) {
      const filePath = path.join(UPLOADS_DIR, path.basename(removed.storedFile));
      if (fs.existsSync(filePath)) {
        fs.unlink(filePath, () => {});
      }
    }
  }

  saveState();
  res.json({ leaderboard: state.leaderboard });
});

app.delete('/api/queue/:id', (req, res) => {
  const idx = state.items.findIndex(v => v.id === req.params.id);
  if (idx !== -1) {
    const [removed] = state.items.splice(idx, 1);
    if (removed?.storedFile) {
      const filePath = path.join(UPLOADS_DIR, path.basename(removed.storedFile));
      if (fs.existsSync(filePath)) {
        fs.unlink(filePath, () => {});
      }
    }
    saveState();
  }
  res.json({ ok: true });
});

app.post('/api/leaderboard/videos/remove', (req, res) => {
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
        const score = Number(entry.totalScore) || 0;
        const count = Number(entry.ratingsCount) || 0;
        return subs > 0 || score > 0 || count > 0;
      });
    sortLeaderboard();
    saveState();
  }
  res.json({ leaderboard: state.leaderboard });
});

app.post('/api/leaderboard/remove', (req, res) => {
  const key = normalizeUser(req.body?.key || req.body?.user);
  if (key) {
    state.leaderboard = state.leaderboard.filter(
      entry => normalizeUser(entry.key || entry.displayName) !== key
    );
    delete state.lastUploadByUser[key];
    delete state.viewerSessions[key];
    saveState();
  }
  res.json({ leaderboard: state.leaderboard });
});

app.listen(PORT, () => {
  console.log(`Reaccion17 corriendo en http://localhost:${PORT}`);
});