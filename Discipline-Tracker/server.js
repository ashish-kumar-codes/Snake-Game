'use strict';

const crypto = require('node:crypto');
const fs = require('node:fs');
const http = require('node:http');
const path = require('node:path');
const { promisify } = require('node:util');
const Database = require('better-sqlite3');
const webpush = require('web-push');

const scrypt = promisify(crypto.scrypt);
const PORT = Number(process.env.PORT) || 3000;
const DATA_DIR = process.env.DATA_DIR || path.join(__dirname, 'data');
const PUBLIC_DIR = path.join(__dirname, 'public');
const MAX_BODY_BYTES = 5 * 1024 * 1024;
const SESSION_TTL_SECONDS = 365 * 24 * 60 * 60; // sliding: refreshed on every app open
const RATE_LIMIT_WINDOW_MS = 15 * 60 * 1000;
const RATE_LIMIT_ATTEMPTS = 12;

fs.mkdirSync(DATA_DIR, { recursive: true });

// Session secret: env var wins; otherwise a secret is stored on the data disk so
// logins survive restarts and redeploys (a changing secret is a classic cause of
// "Your session expired").
function loadSecret() {
  if (process.env.SESSION_SECRET) return process.env.SESSION_SECRET;
  const file = path.join(DATA_DIR, 'session-secret');
  try { return fs.readFileSync(file, 'utf8').trim(); } catch {}
  const secret = crypto.randomBytes(32).toString('hex');
  fs.writeFileSync(file, secret, { mode: 0o600 });
  return secret;
}
const sessionSecret = loadSecret();

// Web Push (VAPID) keys, persisted on the data disk.
function loadVapid() {
  if (process.env.VAPID_PUBLIC_KEY && process.env.VAPID_PRIVATE_KEY) {
    return { publicKey: process.env.VAPID_PUBLIC_KEY, privateKey: process.env.VAPID_PRIVATE_KEY };
  }
  const file = path.join(DATA_DIR, 'vapid.json');
  try { return JSON.parse(fs.readFileSync(file, 'utf8')); } catch {}
  const keys = webpush.generateVAPIDKeys();
  fs.writeFileSync(file, JSON.stringify(keys), { mode: 0o600 });
  return keys;
}
const vapid = loadVapid();
webpush.setVapidDetails(process.env.VAPID_SUBJECT || 'https://discipline-dtdt.onrender.com', vapid.publicKey, vapid.privateKey);
const db = new Database(path.join(DATA_DIR, 'discipline.sqlite'));
db.pragma('journal_mode = WAL');
db.pragma('foreign_keys = ON');
db.exec(`
  CREATE TABLE IF NOT EXISTS users (
    id TEXT PRIMARY KEY,
    email TEXT NOT NULL UNIQUE,
    password_salt TEXT NOT NULL,
    password_hash TEXT NOT NULL,
    created_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP
  );
  CREATE TABLE IF NOT EXISTS user_data (
    user_id TEXT PRIMARY KEY REFERENCES users(id) ON DELETE CASCADE,
    state TEXT NOT NULL,
    updated_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP
  );
  CREATE TABLE IF NOT EXISTS push_subs (
    endpoint TEXT PRIMARY KEY,
    user_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
    sub TEXT NOT NULL,
    created_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP
  );
  CREATE TABLE IF NOT EXISTS push_schedule (
    user_id TEXT PRIMARY KEY REFERENCES users(id) ON DELETE CASCADE,
    tz TEXT NOT NULL DEFAULT 'UTC',
    items TEXT NOT NULL DEFAULT '[]',
    status TEXT NOT NULL DEFAULT '{}',
    updated_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP
  );
  CREATE TABLE IF NOT EXISTS push_sent (key TEXT PRIMARY KEY, sent_at INTEGER NOT NULL);
  CREATE TABLE IF NOT EXISTS push_snooze (
    endpoint TEXT NOT NULL, item_id TEXT NOT NULL, fire_at INTEGER NOT NULL,
    PRIMARY KEY (endpoint, item_id)
  );
`);

const usersByEmail = db.prepare('SELECT id, email, password_salt, password_hash FROM users WHERE email = ?');
const dataByUser = db.prepare('SELECT state FROM user_data WHERE user_id = ?');
const saveUserData = db.prepare(`
  INSERT INTO user_data (user_id, state, updated_at) VALUES (?, ?, CURRENT_TIMESTAMP)
  ON CONFLICT(user_id) DO UPDATE SET state = excluded.state, updated_at = CURRENT_TIMESTAMP
`);
const rateLimits = new Map();

function jsonResponse(res, status, value, headers = {}) {
  const body = JSON.stringify(value);
  res.writeHead(status, {
    'Content-Type': 'application/json; charset=utf-8',
    'Cache-Control': 'no-store',
    'X-Content-Type-Options': 'nosniff',
    ...headers
  });
  res.end(body);
}

function httpError(status, message) {
  const error = new Error(message);
  error.status = status;
  return error;
}

async function readJson(req) {
  const chunks = [];
  let bytes = 0;
  for await (const chunk of req) {
    bytes += chunk.length;
    if (bytes > MAX_BODY_BYTES) throw httpError(413, 'Request is too large.');
    chunks.push(chunk);
  }
  if (!bytes) throw httpError(400, 'A JSON request body is required.');
  try {
    return JSON.parse(Buffer.concat(chunks).toString('utf8'));
  } catch {
    throw httpError(400, 'Request body must be valid JSON.');
  }
}

function validateState(state) {
  if (!state || typeof state !== 'object' || Array.isArray(state)) {
    throw httpError(400, 'Tracker data must be a JSON object.');
  }
  const serialized = JSON.stringify(state);
  if (Buffer.byteLength(serialized, 'utf8') > MAX_BODY_BYTES - 1024) {
    throw httpError(413, 'Tracker data is too large to save.');
  }
  return serialized;
}

function checkRateLimit(req) {
  const now = Date.now();
  const address = req.socket.remoteAddress || 'unknown';
  const entry = rateLimits.get(address);
  if (!entry || now - entry.startedAt >= RATE_LIMIT_WINDOW_MS) {
    rateLimits.set(address, { startedAt: now, attempts: 1 });
    return;
  }
  if (entry.attempts >= RATE_LIMIT_ATTEMPTS) {
    const retrySeconds = Math.ceil((RATE_LIMIT_WINDOW_MS - (now - entry.startedAt)) / 1000);
    throw httpError(429, `Too many attempts. Try again in ${retrySeconds} seconds.`);
  }
  entry.attempts += 1;
}

function issueToken(userId) {
  const payload = Buffer.from(JSON.stringify({
    sub: userId,
    exp: Math.floor(Date.now() / 1000) + SESSION_TTL_SECONDS
  })).toString('base64url');
  const signature = crypto.createHmac('sha256', sessionSecret).update(payload).digest('base64url');
  return `${payload}.${signature}`;
}

function verifyToken(req) {
  const match = /^Bearer ([A-Za-z0-9._-]+)$/.exec(req.headers.authorization || '');
  if (!match) throw httpError(401, 'Please sign in again.');

  const [payload, signature] = match[1].split('.');
  if (!payload || !signature) throw httpError(401, 'Please sign in again.');
  const expected = crypto.createHmac('sha256', sessionSecret).update(payload).digest();
  let actual;
  try {
    actual = Buffer.from(signature, 'base64url');
  } catch {
    throw httpError(401, 'Please sign in again.');
  }
  if (actual.length !== expected.length || !crypto.timingSafeEqual(actual, expected)) {
    throw httpError(401, 'Please sign in again.');
  }

  let claims;
  try {
    claims = JSON.parse(Buffer.from(payload, 'base64url').toString('utf8'));
  } catch {
    throw httpError(401, 'Please sign in again.');
  }
  if (typeof claims.sub !== 'string' || claims.exp <= Date.now() / 1000) {
    throw httpError(401, 'Your session has expired. Please sign in again.');
  }
  const user = db.prepare('SELECT id, email FROM users WHERE id = ?').get(claims.sub);
  if (!user) throw httpError(401, 'Please sign in again.');
  return user;
}

function stateFor(userId) {
  const row = dataByUser.get(userId);
  if (!row) return {};
  try {
    return JSON.parse(row.state);
  } catch {
    throw new Error(`Saved tracker data for user ${userId} is not valid JSON.`);
  }
}


// ---------------------------------------------------------------- Web Push
const subByEndpoint = db.prepare('SELECT endpoint, user_id, sub FROM push_subs WHERE endpoint = ?');
const subsByUser = db.prepare('SELECT endpoint, sub FROM push_subs WHERE user_id = ?');
const deleteSub = db.prepare('DELETE FROM push_subs WHERE endpoint = ?');
const scheduleByUser = db.prepare('SELECT tz, items, status FROM push_schedule WHERE user_id = ?');

const ACTIONS = {
  water: [{ action: 'drank', title: 'I drank a glass' }, { action: 'snooze', title: 'Snooze 10 min' }],
  gym: [{ action: 'open', title: 'Open app' }, { action: 'snooze', title: 'Snooze 10 min' }]
};

function buildPayload(item) {
  const type = item.type === 'gym' ? 'gym' : 'water';
  return {
    title: String(item.title || (type === 'gym' ? 'Gym time' : 'Time to drink water')).slice(0, 80),
    body: String(item.body || '').slice(0, 200),
    type,
    itemId: String(item.id || type),
    tag: `${type}-${item.id || ''}`,
    actions: ACTIONS[type],
    force: item.id === 'water-test'
  };
}

async function pushTo(row, payload) {
  try {
    await webpush.sendNotification(JSON.parse(row.sub), JSON.stringify(payload), { TTL: 900, urgency: 'high' });
    return true;
  } catch (error) {
    if ([404, 410, 401, 403].includes(error.statusCode)) deleteSub.run(row.endpoint);
    else console.error('Push failed:', error.statusCode || error.message);
    return false;
  }
}

async function pushToUser(userId, payload) {
  let sent = 0;
  for (const row of subsByUser.all(userId)) if (await pushTo(row, payload)) sent += 1;
  return sent;
}

function localParts(tz, now = new Date()) {
  const opts = { year: 'numeric', month: '2-digit', day: '2-digit', hour: '2-digit', minute: '2-digit', weekday: 'short', hourCycle: 'h23' };
  let fmt;
  try { fmt = new Intl.DateTimeFormat('en-CA', { timeZone: tz, ...opts }); }
  catch { fmt = new Intl.DateTimeFormat('en-CA', { timeZone: 'UTC', ...opts }); }
  const o = {};
  for (const p of fmt.formatToParts(now)) o[p.type] = p.value;
  return {
    date: `${o.year}-${o.month}-${o.day}`,
    minutes: Number(o.hour) * 60 + Number(o.minute),
    dow: ['Sun', 'Mon', 'Tue', 'Wed', 'Thu', 'Fri', 'Sat'].indexOf(o.weekday)
  };
}

function shouldSkip(item, status, today) {
  if (!status || status.date !== today) return false;
  if (item.type === 'water' && Number.isFinite(item.needMl) && Number(status.waterMl) >= item.needMl) return true;
  if (item.type === 'gym' && status.workoutDone) return true;
  return false;
}

const markSent = db.prepare('INSERT OR IGNORE INTO push_sent (key, sent_at) VALUES (?, ?)');
const GRACE_MINUTES = 20; // late-start catch-up window (e.g. after a server restart)
let ticking = false;

async function pushTick() {
  if (ticking) return;
  ticking = true;
  try {
    const now = Date.now();
    for (const row of db.prepare('SELECT user_id, tz, items, status FROM push_schedule').all()) {
      let items; let status;
      try { items = JSON.parse(row.items); status = JSON.parse(row.status); } catch { continue; }
      const local = localParts(row.tz);
      for (const item of items) {
        const [h, m] = item.time.split(':').map(Number);
        const diff = local.minutes - (h * 60 + m);
        if (diff < 0 || diff >= GRACE_MINUTES) continue;
        if (Array.isArray(item.days) && item.days.length && !item.days.includes(local.dow)) continue;
        if (shouldSkip(item, status, local.date)) continue;
        if (markSent.run(`${row.user_id}|${local.date}|${item.id}`, now).changes === 0) continue;
        await pushToUser(row.user_id, buildPayload(item));
      }
    }
    // snoozed reminders
    for (const z of db.prepare('SELECT endpoint, item_id, fire_at FROM push_snooze WHERE fire_at <= ?').all(now)) {
      db.prepare('DELETE FROM push_snooze WHERE endpoint = ? AND item_id = ?').run(z.endpoint, z.item_id);
      const sub = subByEndpoint.get(z.endpoint);
      if (!sub) continue;
      let item = { id: z.item_id, type: z.item_id.startsWith('gym') ? 'gym' : 'water' };
      const sched = scheduleByUser.get(sub.user_id);
      if (sched) {
        try { item = JSON.parse(sched.items).find(i => i.id === z.item_id) || item; } catch {}
      }
      await pushTo(sub, buildPayload(item));
    }
    db.prepare('DELETE FROM push_sent WHERE sent_at < ?').run(now - 3 * 24 * 3600 * 1000);
  } catch (error) {
    console.error('Push scheduler error:', error);
  } finally {
    ticking = false;
  }
}
setInterval(pushTick, 30 * 1000);

function cleanItems(raw) {
  if (!Array.isArray(raw) || raw.length > 60) throw httpError(400, 'Invalid reminder list.');
  return raw.map(i => {
    if (!i || typeof i !== 'object' || !/^\d{1,2}:\d{2}$/.test(i.time || '')) throw httpError(400, 'Invalid reminder time.');
    const [h, m] = i.time.split(':').map(Number);
    if (h > 23 || m > 59) throw httpError(400, 'Invalid reminder time.');
    return {
      id: String(i.id || '').slice(0, 40) || `${i.type}-${i.time}`,
      type: i.type === 'gym' ? 'gym' : 'water',
      time: `${String(h).padStart(2, '0')}:${String(m).padStart(2, '0')}`,
      days: Array.isArray(i.days) ? i.days.map(Number).filter(d => d >= 0 && d <= 6) : [],
      title: String(i.title || '').slice(0, 80),
      body: String(i.body || '').slice(0, 200),
      needMl: Number.isFinite(Number(i.needMl)) && i.needMl !== null ? Number(i.needMl) : null
    };
  });
}

async function handlePush(req, res, url) {
  if (url.pathname === '/api/push/key' && req.method === 'GET') {
    return jsonResponse(res, 200, { publicKey: vapid.publicKey });
  }
  if (url.pathname === '/api/push/subscribe' && req.method === 'POST') {
    const user = verifyToken(req);
    const body = await readJson(req);
    const sub = body.subscription;
    if (!sub || typeof sub.endpoint !== 'string' || !sub.keys || !sub.keys.p256dh || !sub.keys.auth) {
      throw httpError(400, 'Invalid push subscription.');
    }
    db.prepare(`INSERT INTO push_subs (endpoint, user_id, sub) VALUES (?, ?, ?)
      ON CONFLICT(endpoint) DO UPDATE SET user_id = excluded.user_id, sub = excluded.sub`)
      .run(sub.endpoint, user.id, JSON.stringify(sub));
    if (typeof body.tz === 'string') {
      db.prepare(`INSERT INTO push_schedule (user_id, tz) VALUES (?, ?)
        ON CONFLICT(user_id) DO UPDATE SET tz = excluded.tz`).run(user.id, body.tz.slice(0, 64));
    }
    return jsonResponse(res, 200, { ok: true });
  }
  if (url.pathname === '/api/push/unsubscribe' && req.method === 'POST') {
    const user = verifyToken(req);
    const body = await readJson(req);
    db.prepare('DELETE FROM push_subs WHERE endpoint = ? AND user_id = ?').run(String(body.endpoint || ''), user.id);
    return jsonResponse(res, 200, { ok: true });
  }
  if (url.pathname === '/api/push/schedule' && req.method === 'PUT') {
    const user = verifyToken(req);
    const body = await readJson(req);
    const cur = scheduleByUser.get(user.id) || { tz: 'UTC', items: '[]', status: '{}' };
    const tz = typeof body.tz === 'string' ? body.tz.slice(0, 64) : cur.tz;
    const items = body.items !== undefined ? JSON.stringify(cleanItems(body.items)) : cur.items;
    let status = cur.status;
    if (body.status && typeof body.status === 'object') {
      status = JSON.stringify({
        date: String(body.status.date || '').slice(0, 10),
        waterMl: Number(body.status.waterMl) || 0,
        workoutDone: !!body.status.workoutDone
      });
    }
    db.prepare(`INSERT INTO push_schedule (user_id, tz, items, status, updated_at) VALUES (?, ?, ?, ?, CURRENT_TIMESTAMP)
      ON CONFLICT(user_id) DO UPDATE SET tz = excluded.tz, items = excluded.items, status = excluded.status, updated_at = CURRENT_TIMESTAMP`)
      .run(user.id, tz, items, status);
    return jsonResponse(res, 200, { ok: true });
  }
  if (url.pathname === '/api/push/test' && req.method === 'POST') {
    const user = verifyToken(req);
    if (!subsByUser.all(user.id).length) throw httpError(409, 'No active device is registered for notifications. Tap "Allow notifications" first.');
    const delay = Math.max(0, Math.min(30, Number(body.delay) || 0));
    const payload = buildPayload({
      id: 'water-test', type: 'water', title: 'Test reminder',
      body: 'Push works. You will get reminders even when the app is closed.'
    });
    setTimeout(() => pushToUser(user.id, payload).catch(() => {}), delay * 1000);
    return jsonResponse(res, 200, { ok: true, delay });
  }
  if (url.pathname === '/api/push/snooze' && req.method === 'POST') {
    // Called by the service worker; the secret push endpoint URL identifies the device.
    const body = await readJson(req);
    const endpoint = String(body.endpoint || '');
    if (!subByEndpoint.get(endpoint)) throw httpError(404, 'Unknown device.');
    const itemId = String(body.itemId || 'water').slice(0, 40);
    db.prepare(`INSERT INTO push_snooze (endpoint, item_id, fire_at) VALUES (?, ?, ?)
      ON CONFLICT(endpoint, item_id) DO UPDATE SET fire_at = excluded.fire_at`)
      .run(endpoint, itemId, Date.now() + 10 * 60 * 1000);
    return jsonResponse(res, 200, { ok: true });
  }
  return null;
}

const MIME = { '.png': 'image/png', '.jpg': 'image/jpeg', '.jpeg': 'image/jpeg', '.webp': 'image/webp', '.svg': 'image/svg+xml' };

function sendFile(req, res, filePath, contentType, cacheControl = 'public, max-age=3600') {
  const body = fs.readFileSync(filePath);
  res.writeHead(200, {
    'Content-Type': contentType,
    'Content-Length': body.length,
    'Cache-Control': cacheControl,
    'X-Content-Type-Options': 'nosniff',
    'X-Frame-Options': 'DENY',
    'Referrer-Policy': 'strict-origin-when-cross-origin'
  });
  res.end(req.method === 'HEAD' ? undefined : body);
}

async function handleApi(req, res, url) {
  if (url.pathname === '/api/health' && req.method === 'GET') {
    return jsonResponse(res, 200, { ok: true });
  }

  if (url.pathname.startsWith('/api/push/')) {
    const handled = await handlePush(req, res, url);
    if (handled !== null) return handled;
  }

  if (url.pathname === '/api/auth/register' && req.method === 'POST') {
    checkRateLimit(req);
    const body = await readJson(req);
    const email = typeof body.email === 'string' ? body.email.trim().toLowerCase() : '';
    const password = typeof body.password === 'string' ? body.password : '';
    if (email.length > 254 || !/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email)) {
      throw httpError(400, 'Enter a valid email address.');
    }
    if (password.length < 10 || password.length > 256) {
      throw httpError(400, 'Choose a password with at least 10 characters.');
    }
    const initialState = validateState(body.initialState || {});
    if (usersByEmail.get(email)) throw httpError(409, 'An account with that email already exists.');

    const id = crypto.randomUUID();
    const salt = crypto.randomBytes(16).toString('hex');
    const passwordHash = await scrypt(password, salt, 64);
    const createUser = db.transaction(() => {
      db.prepare('INSERT INTO users (id, email, password_salt, password_hash) VALUES (?, ?, ?, ?)')
        .run(id, email, salt, passwordHash.toString('hex'));
      saveUserData.run(id, initialState);
    });
    createUser();
    return jsonResponse(res, 201, {
      token: issueToken(id),
      user: { email },
      state: JSON.parse(initialState)
    });
  }

  if (url.pathname === '/api/auth/login' && req.method === 'POST') {
    checkRateLimit(req);
    const body = await readJson(req);
    const email = typeof body.email === 'string' ? body.email.trim().toLowerCase() : '';
    const password = typeof body.password === 'string' ? body.password : '';
    const user = usersByEmail.get(email);
    if (!user || password.length > 256) throw httpError(401, 'Email or password is incorrect.');

    const candidate = await scrypt(password, user.password_salt, 64);
    const expected = Buffer.from(user.password_hash, 'hex');
    if (candidate.length !== expected.length || !crypto.timingSafeEqual(candidate, expected)) {
      throw httpError(401, 'Email or password is incorrect.');
    }
    return jsonResponse(res, 200, {
      token: issueToken(user.id),
      user: { email: user.email },
      state: stateFor(user.id)
    });
  }

  if (url.pathname === '/api/state' && req.method === 'GET') {
    const user = verifyToken(req);
    return jsonResponse(res, 200, { user: { email: user.email }, state: stateFor(user.id), token: issueToken(user.id) });
  }

  if (url.pathname === '/api/state' && req.method === 'PUT') {
    const user = verifyToken(req);
    const body = await readJson(req);
    const serialized = validateState(body.state);
    saveUserData.run(user.id, serialized);
    return jsonResponse(res, 200, { ok: true, savedAt: new Date().toISOString() });
  }

  return jsonResponse(res, 404, { error: 'API route not found.' });
}

const server = http.createServer(async (req, res) => {
  try {
    const url = new URL(req.url, 'http://localhost');
    if (url.pathname.startsWith('/api/')) {
      await handleApi(req, res, url);
      return;
    }
    if (req.method !== 'GET' && req.method !== 'HEAD') {
      jsonResponse(res, 405, { error: 'Method not allowed.' }, { Allow: 'GET, HEAD' });
      return;
    }
    if (url.pathname === '/' || url.pathname === '/index.html') {
      const html = fs.readFileSync(path.join(PUBLIC_DIR, 'index.html'), 'utf8')
        .replace('</head>', '<style>body:not(.app-ready) #nav,body:not(.app-ready) #main,body:not(.app-ready) .fab{visibility:hidden}</style></head>')
        .replace('</body>', '<script src="/app.js"></script></body>');
      res.writeHead(200, {
        'Content-Type': 'text/html; charset=utf-8',
        'Cache-Control': 'no-store',
        'X-Content-Type-Options': 'nosniff',
        'X-Frame-Options': 'DENY',
        'Referrer-Policy': 'strict-origin-when-cross-origin'
      });
      res.end(html);
      return;
    }
    if (url.pathname === '/app.js') {
      sendFile(req, res, path.join(PUBLIC_DIR, 'app.js'), 'text/javascript; charset=utf-8', 'no-store');
      return;
    }
    const staticFiles = {
      '/manifest.json': ['manifest.json', 'application/manifest+json; charset=utf-8', 'no-store'],
      '/service-worker.js': ['service-worker.js', 'text/javascript; charset=utf-8', 'no-store']
    };
    const staticFile = staticFiles[url.pathname];
    if (staticFile) {
      sendFile(req, res, path.join(PUBLIC_DIR, staticFile[0]), staticFile[1], staticFile[2]);
      return;
    }
    if (url.pathname.startsWith('/assets/')) {
      const assetsDir = path.join(PUBLIC_DIR, 'assets');
      let rel;
      try { rel = decodeURIComponent(url.pathname); } catch { rel = ''; }
      const filePath = path.join(PUBLIC_DIR, path.normalize(rel));
      const type = MIME[path.extname(filePath).toLowerCase()];
      if (type && filePath.startsWith(assetsDir + path.sep) && fs.existsSync(filePath)) {
        sendFile(req, res, filePath, type);
        return;
      }
    }

    jsonResponse(res, 404, { error: 'Page not found.' });
  } catch (error) {
    const status = Number.isInteger(error.status) ? error.status : 500;
    if (status >= 500) console.error(error);
    if (!res.headersSent) {
      jsonResponse(res, status, { error: status === 500 ? 'Something went wrong. Please try again.' : error.message },
        status === 429 && error.message.match(/(\d+) seconds/) ? { 'Retry-After': error.message.match(/(\d+) seconds/)[1] } : {});
    } else {
      res.destroy();
    }
  }
});

server.listen(PORT, '0.0.0.0', () => {
  console.log(`Discipline Tracker is listening on port ${PORT}.`);
});

function shutdown() {
  server.close(() => {
    db.close();
    process.exit(0);
  });
}

process.on('SIGINT', shutdown);
process.on('SIGTERM', shutdown);
