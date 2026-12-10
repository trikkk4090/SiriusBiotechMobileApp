import { createServer } from 'node:http';
import { randomBytes, randomInt, randomUUID, scryptSync, timingSafeEqual, createHash } from 'node:crypto';
import { DatabaseSync } from 'node:sqlite';
import { mkdirSync, readFileSync } from 'node:fs';
import { dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { loadVenueRouting, makeVenueRoute, VenueRouteError } from './venue-routing.mjs';

const root = dirname(fileURLToPath(import.meta.url));
const dbPath = resolve(process.env.SIRIUS_DB_PATH || `${root}/data/sirius-dev.sqlite`);
mkdirSync(dirname(dbPath), { recursive: true });
const db = new DatabaseSync(dbPath);
const venueRouting = loadVenueRouting();
db.exec(`
PRAGMA foreign_keys = ON;
PRAGMA journal_mode = WAL;
CREATE TABLE IF NOT EXISTS users (
  id TEXT PRIMARY KEY, email TEXT NOT NULL UNIQUE, password_salt TEXT NOT NULL,
  password_hash TEXT NOT NULL, email_verified_at TEXT NOT NULL,
  account_status TEXT NOT NULL DEFAULT 'active', created_at TEXT NOT NULL, updated_at TEXT NOT NULL
);
CREATE TABLE IF NOT EXISTS profiles (
  user_id TEXT PRIMARY KEY REFERENCES users(id), full_name TEXT NOT NULL DEFAULT '',
  organization TEXT NOT NULL DEFAULT '', position_status TEXT NOT NULL DEFAULT '',
  category TEXT NOT NULL DEFAULT '', interests_json TEXT NOT NULL DEFAULT '[]',
  about TEXT NOT NULL DEFAULT '', phone TEXT NOT NULL DEFAULT '', phone_normalized TEXT NOT NULL DEFAULT '', avatar_data BLOB, avatar_mime_type TEXT, completed INTEGER NOT NULL DEFAULT 0, updated_at TEXT NOT NULL
);
CREATE TABLE IF NOT EXISTS email_challenges (
  email TEXT NOT NULL, purpose TEXT NOT NULL, code_hash TEXT NOT NULL,
  expires_at INTEGER NOT NULL, attempts INTEGER NOT NULL DEFAULT 0,
  sent_at INTEGER NOT NULL, payload_json TEXT NOT NULL DEFAULT '{}',
  PRIMARY KEY(email, purpose)
);
CREATE TABLE IF NOT EXISTS pending_registrations (
  email TEXT PRIMARY KEY, password_salt TEXT NOT NULL, password_hash TEXT NOT NULL, created_at TEXT NOT NULL
);
CREATE TABLE IF NOT EXISTS sessions (
  token_hash TEXT PRIMARY KEY, user_id TEXT NOT NULL REFERENCES users(id),
  expires_at INTEGER NOT NULL, created_at TEXT NOT NULL
);
CREATE TABLE IF NOT EXISTS admin_audit_log (
  id INTEGER PRIMARY KEY AUTOINCREMENT, actor_id TEXT NOT NULL, action TEXT NOT NULL,
  object_type TEXT NOT NULL, object_id TEXT NOT NULL, created_at TEXT NOT NULL, details_json TEXT NOT NULL DEFAULT '{}'
);
CREATE TABLE IF NOT EXISTS local_content (
  kind TEXT NOT NULL CHECK(kind IN ('posts', 'sessions')),
  id TEXT NOT NULL, payload_json TEXT NOT NULL, updated_at TEXT NOT NULL,
  PRIMARY KEY(kind, id)
);
CREATE INDEX IF NOT EXISTS idx_sessions_user ON sessions(user_id);
CREATE INDEX IF NOT EXISTS idx_users_status ON users(account_status);
`);

const profileColumns = new Set(db.prepare('PRAGMA table_info(profiles)').all().map(column => column.name));
if (!profileColumns.has('avatar_data')) db.exec('ALTER TABLE profiles ADD COLUMN avatar_data BLOB');
if (!profileColumns.has('avatar_mime_type')) db.exec('ALTER TABLE profiles ADD COLUMN avatar_mime_type TEXT');
if (!profileColumns.has('phone')) db.exec("ALTER TABLE profiles ADD COLUMN phone TEXT NOT NULL DEFAULT ''");
if (!profileColumns.has('phone_normalized')) db.exec("ALTER TABLE profiles ADD COLUMN phone_normalized TEXT NOT NULL DEFAULT ''");
if (profileColumns.has('user_tag')) {
  db.exec('DROP INDEX IF EXISTS idx_profiles_user_tag_unique');
  db.exec('ALTER TABLE profiles DROP COLUMN user_tag');
}
db.exec("CREATE UNIQUE INDEX IF NOT EXISTS idx_profiles_phone_unique ON profiles(phone_normalized) WHERE phone_normalized <> '';");
const nowIso = () => new Date().toISOString();
const digest = value => createHash('sha256').update(value).digest('hex');
const challengePepper = process.env.CHALLENGE_PEPPER || 'local-only-pepper';
const challengeDigest = value => createHash('sha256').update(challengePepper + ':' + value).digest('hex');
if (process.env.NODE_ENV === 'production' && !process.env.CHALLENGE_PEPPER) throw new Error('CHALLENGE_PEPPER must be configured in production.');
const loginAttempts = new Map();
const remoteContentBaseUrl = String(process.env.SIRIUS_CONTENT_BASE_URL || '').replace(/\/$/, '');
const remoteContentAdminCode = process.env.SIRIUS_CONTENT_ADMIN_CODE || '';
const localContentToken = process.env.NODE_ENV === 'development' ? process.env.SIRIUS_LOCAL_CONTENT_TOKEN : '';
const remoteContentCacheTtlMs = Math.max(5_000, Number(process.env.SIRIUS_CONTENT_CACHE_TTL_MS) || 30_000);
let remoteContentCookie = '';
let remoteContentLogin;
const remoteContentCache = new Map();
const remoteContentRequests = new Map();
function guardLogin(key) { const item = loginAttempts.get(key); if (item?.blockedUntil > Date.now()) fail(429, 'LOGIN_RATE_LIMITED', 'Слишком много попыток входа. Попробуйте позже.'); }
function recordLoginFailure(key) { const item = loginAttempts.get(key) || { count: 0, blockedUntil: 0 }; item.count += 1; if (item.count >= 5) item.blockedUntil = Date.now() + 15 * 60_000; loginAttempts.set(key, item); }
function clearLoginFailures(key) { loginAttempts.delete(key); }
const hashPassword = password => {
  const salt = randomBytes(16).toString('hex');
  return { salt, hash: scryptSync(password, salt, 64).toString('hex') };
};
const passwordMatches = (password, salt, expectedHex) => {
  const actual = scryptSync(password, salt, 64);
  const expected = Buffer.from(expectedHex, 'hex');
  return actual.length === expected.length && timingSafeEqual(actual, expected);
};
const categories = new Set([
  'Сотрудник научно-образовательной организации', 'Студент',
  'Сотрудник коммерческой организации или НКО', 'Спикер', 'Партнёр', 'Организатор'
]);
function normalizePhone(value) {
  let digits = String(value || '').replace(/\D/g, '');
  if (digits.length === 11 && digits.startsWith('8')) digits = `7${digits.slice(1)}`;
  else if (digits.length === 10) digits = `7${digits}`;
  return digits;
}
class HttpError extends Error { constructor(status, code, message) { super(message); this.status = status; this.code = code; } }
const fail = (status, code, message) => { throw new HttpError(status, code, message); };
function send(res, status, payload) {
  res.writeHead(status, { 'Content-Type': 'application/json; charset=utf-8', 'Cache-Control': 'no-store' });
  res.end(JSON.stringify(payload));
}
async function readJson(req, maxBytes = 64 * 1024) {
  const chunks = [];
  let size = 0;
  for await (const chunk of req) {
    size += chunk.length;
    if (size > maxBytes) fail(413, 'BODY_TOO_LARGE', 'Запрос слишком большой.');
    chunks.push(chunk);
  }
  const raw = Buffer.concat(chunks).toString('utf8');
  try { return raw ? JSON.parse(raw) : {}; }
  catch { fail(400, 'INVALID_JSON', 'Не удалось прочитать данные запроса.'); }
}
function normalizeEmail(value) { return String(value || '').trim().toLowerCase(); }
function validateEmail(email) {
  if (email.length > 254 || !/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email)) fail(400, 'INVALID_EMAIL', 'Введите корректный адрес электронной почты.');
}
function allowedEmail(email) {
  const file = process.env.ALLOWED_EMAILS_FILE;
  if (!file) return process.env.NODE_ENV !== 'production' && process.env.ALLOW_ANY_EMAIL !== 'false';
  let lines;
  try { lines = readFileSync(resolve(file), 'utf8').split(/\r?\n/).map(x => x.trim().toLowerCase()).filter(x => x && !x.startsWith('#')); }
  catch { fail(503, 'ALLOWLIST_UNAVAILABLE', 'Список разрешённых адресов временно недоступен.'); }
  return lines.includes(email);
}
async function deliverCode(email, purpose, code) {
  const mailerUrl = process.env.MAILER_URL;
  if (mailerUrl) {
    const response = await fetch(mailerUrl, {
      method: 'POST', headers: { 'Content-Type': 'application/json', ...(process.env.MAILER_TOKEN ? { Authorization: `Bearer ${process.env.MAILER_TOKEN}` } : {}) },
      body: JSON.stringify({ to: email, template: purpose === 'verify' ? 'email-verification' : 'password-reset', code, expiresInMinutes: 10 })
    });
    if (!response.ok) fail(502, 'MAIL_DELIVERY_FAILED', 'Не удалось отправить письмо. Попробуйте позже.');
  } else if (process.env.NODE_ENV === 'production') {
    fail(503, 'MAILER_NOT_CONFIGURED', 'Отправка почты не настроена.');
  } else {
    console.log(`[DEV EMAIL] ${purpose} code for ${email}: ${code}`);
  }
}
async function createChallenge(email, purpose, payload = {}) {
  const previous = db.prepare('SELECT sent_at FROM email_challenges WHERE email=? AND purpose=?').get(email, purpose);
  const now = Date.now();
  if (previous && now - previous.sent_at < 60_000) fail(429, 'RESEND_TOO_SOON', 'Повторная отправка кода будет доступна через минуту.');
  const code = String(randomInt(100000, 1_000_000));
  db.prepare(`INSERT INTO email_challenges(email,purpose,code_hash,expires_at,attempts,sent_at,payload_json)
    VALUES(?,?,?,?,0,?,?) ON CONFLICT(email,purpose) DO UPDATE SET code_hash=excluded.code_hash,
    expires_at=excluded.expires_at,attempts=0,sent_at=excluded.sent_at,payload_json=excluded.payload_json`)
    .run(email, purpose, challengeDigest(code), now + 10 * 60_000, now, JSON.stringify(payload));
  await deliverCode(email, purpose, code);
  return process.env.NODE_ENV !== 'production' && process.env.EXPOSE_DEV_CODES !== 'false' ? code : undefined;
}
function verifyChallenge(email, purpose, code) {
  const row = db.prepare('SELECT * FROM email_challenges WHERE email=? AND purpose=?').get(email, purpose);
  if (!row || row.expires_at < Date.now()) fail(400, 'CODE_EXPIRED', 'Код истёк или не найден. Запросите новый код.');
  if (row.attempts >= 5) fail(429, 'TOO_MANY_CODE_ATTEMPTS', 'Слишком много попыток. Запросите новый код.');
  if (challengeDigest(String(code || '')) !== row.code_hash) {
    db.prepare('UPDATE email_challenges SET attempts=attempts+1 WHERE email=? AND purpose=?').run(email, purpose);
    fail(400, 'INVALID_CODE', 'Код не подошёл. Проверьте письмо и попробуйте ещё раз.');
  }
  db.prepare('DELETE FROM email_challenges WHERE email=? AND purpose=?').run(email, purpose);
}
function newSession(userId) {
  const token = randomBytes(32).toString('base64url');
  db.prepare('INSERT INTO sessions(token_hash,user_id,expires_at,created_at) VALUES(?,?,?,?)')
    .run(digest(token), userId, Date.now() + 30 * 24 * 60 * 60_000, nowIso());
  return token;
}
function getAuth(req) {
  const token = /^Bearer (.+)$/i.exec(req.headers.authorization || '')?.[1];
  if (!token) fail(401, 'AUTH_REQUIRED', 'Войдите в аккаунт.');
  const row = db.prepare(`SELECT u.id,u.email,u.account_status FROM sessions s JOIN users u ON u.id=s.user_id
    WHERE s.token_hash=? AND s.expires_at>?`).get(digest(token), Date.now());
  if (!row || row.account_status !== 'active') fail(401, 'SESSION_EXPIRED', 'Сеанс завершён. Войдите снова.');
  return { ...row, token };
}
function bundle(user) {
  const profile = db.prepare('SELECT * FROM profiles WHERE user_id=?').get(user.id);
  return {
    id: user.id, email: user.email, emailVerified: true,
    profileComplete: Boolean(profile?.completed),
    profile: profile ? {
      fullName: profile.full_name, organization: profile.organization, positionStatus: profile.position_status,
      category: profile.category, interests: JSON.parse(profile.interests_json), about: profile.about,
      phone: profile.phone,
      avatarBase64: profile.avatar_data ? Buffer.from(profile.avatar_data).toString('base64') : null,
      avatarMimeType: profile.avatar_mime_type || null
    } : null
  };
}

function cookieHeader(response) {
  const values = typeof response.headers.getSetCookie === 'function'
    ? response.headers.getSetCookie()
    : [response.headers.get('set-cookie')].filter(Boolean);
  return values.map(value => value.split(';', 1)[0]).filter(Boolean).join('; ');
}

async function loginToContentPanel() {
  if (!remoteContentBaseUrl || !remoteContentAdminCode) {
    fail(503, 'CONTENT_SYNC_NOT_CONFIGURED', 'На сервере не настроен доступ к панели организатора.');
  }
  let response;
  try {
    response = await fetch(`${remoteContentBaseUrl}/admin/login`, {
      method: 'POST',
      redirect: 'error',
      signal: AbortSignal.timeout(5_000),
      headers: { 'Accept': 'application/json', 'Content-Type': 'application/json' },
      body: JSON.stringify({ code: remoteContentAdminCode })
    });
  } catch {
    fail(502, 'CONTENT_SOURCE_UNAVAILABLE', 'Панель организатора временно недоступна.');
  }
  if (!response.ok) fail(502, 'CONTENT_SOURCE_AUTH_FAILED', 'Не удалось авторизовать сервер в панели организатора.');
  await response.body?.cancel();
  const cookie = cookieHeader(response);
  if (!cookie) fail(502, 'CONTENT_SOURCE_AUTH_FAILED', 'Панель организатора не выдала серверную сессию.');
  return cookie;
}

async function getContentCookie(rejectedCookie) {
  if (remoteContentCookie && remoteContentCookie !== rejectedCookie) return remoteContentCookie;
  remoteContentLogin ??= loginToContentPanel().finally(() => { remoteContentLogin = undefined; });
  remoteContentCookie = await remoteContentLogin;
  return remoteContentCookie;
}

function publishedPosts(payload) {
  if (!Array.isArray(payload)) fail(502, 'NEWS_SOURCE_INVALID', 'Панель организатора вернула новости в неизвестном формате.');
  return payload.filter(row => row?.label === 'PUBLISHED')
    .map((row, index) => ({
      id: String(row.id || `post-${index}`),
      title: String(row.title || '').trim(),
      description: String(row.description || '').trim(),
      date: String(row.date || '').trim(),
      startTime: String(row.start_time || row.startTime || '').trim(),
      endTime: String(row.end_time || row.endTime || '').trim(),
      room: String(row.room ?? '').trim(),
      label: String(row.label || '').trim(),
      url: webNewsUrl(row.url)
    }))
    .filter(row => row.title);
}

function publishedSessions(payload) {
  return payload.filter(row => {
    const status = row?.label || row?.status;
    return status === 'PUBLISHED' || /^ADAPTED\d{4}$/.test(status);
  }).map(row => {
    const speakers = Array.isArray(row.speakers) ? row.speakers : [];
    return {
      id: String(row.id ?? '').trim(),
      title: String(row.title ?? '').trim(),
      date: String(row.date ?? '').trim(),
      startTime: String(row.start_time ?? '').trim(),
      endTime: String(row.end_time ?? '').trim(),
      room: String(row.room ?? '').trim(),
      description: String(row.description ?? '').trim(),
      speakers: [...new Set(speakers.map(speaker => String(speaker?.name ?? '').trim()).filter(Boolean))],
      speaker: String(row.speaker ?? '').trim(),
    };
  }).filter(row => row.id && row.title && /^\d{4}-\d{2}-\d{2}$/.test(row.date));
}

function listLocalContent(kind) {
  return db.prepare('SELECT payload_json FROM local_content WHERE kind=? ORDER BY rowid DESC')
    .all(kind).map(row => JSON.parse(row.payload_json));
}

async function handleLocalContent(req, res, kind, id) {
  if (!['127.0.0.1', '::1', '::ffff:127.0.0.1'].includes(req.socket.remoteAddress)) {
    fail(403, 'ADMIN_LOCAL_ONLY', 'Административный API доступен только локально.');
  }
  const token = /^Bearer (.+)$/i.exec(req.headers.authorization || '')?.[1];
  if (!token || !timingSafeEqual(Buffer.from(digest(token), 'hex'), Buffer.from(digest(localContentToken), 'hex'))) {
    fail(401, 'ADMIN_AUTH_REQUIRED', 'Нужен локальный административный токен.');
  }

  const method = req.method;
  if (method === 'GET' && !id) return send(res, 200, listLocalContent(kind));
  if (!(id ? ['GET', 'PUT', 'PATCH', 'DELETE'] : ['POST']).includes(method)) {
    res.setHeader('Allow', id ? 'GET, PUT, PATCH, DELETE' : 'GET, POST');
    fail(405, 'METHOD_NOT_ALLOWED', 'Метод недоступен для этого маршрута.');
  }

  let body;
  if (['POST', 'PUT', 'PATCH'].includes(method)) {
    body = await readJson(req);
    if (!body || typeof body !== 'object' || Array.isArray(body)) {
      fail(400, 'INVALID_CONTENT', 'Ожидается JSON-объект.');
    }
    if (Object.hasOwn(body, 'id')) {
      const validId = typeof body.id === 'string' || Number.isSafeInteger(body.id);
      if (!validId || !/^[A-Za-z0-9_-]{1,128}$/.test(String(body.id)) || (id && id !== String(body.id))) {
        fail(400, 'INVALID_CONTENT_ID', 'Недопустимый идентификатор записи.');
      }
    }
  }

  const recordId = id ?? String(body.id ?? randomUUID());
  const selectRecord = db.prepare('SELECT payload_json FROM local_content WHERE kind=? AND id=?');
  if (method === 'GET') {
    const existing = selectRecord.get(kind, recordId);
    if (!existing) fail(404, 'CONTENT_NOT_FOUND', 'Запись не найдена.');
    return send(res, 200, JSON.parse(existing.payload_json));
  }

  let record;
  const now = nowIso();
  db.exec('BEGIN IMMEDIATE');
  try {
    const existing = selectRecord.get(kind, recordId);
    if (method === 'POST' && existing) fail(409, 'CONTENT_EXISTS', 'Запись с таким идентификатором уже существует.');
    if (method !== 'POST' && !existing) fail(404, 'CONTENT_NOT_FOUND', 'Запись не найдена.');
    if (method === 'DELETE') {
      db.prepare('DELETE FROM local_content WHERE kind=? AND id=?').run(kind, recordId);
    } else {
      const previous = existing && JSON.parse(existing.payload_json);
      record = { ...(method === 'PATCH' ? previous : {}), ...body, id: previous?.id ?? body.id ?? recordId };
      if (typeof record.title !== 'string' || !record.title.trim()) {
        fail(400, 'INVALID_CONTENT', 'Укажите заголовок записи.');
      }
      db.prepare(`INSERT INTO local_content(kind,id,payload_json,updated_at) VALUES(?,?,?,?)
        ON CONFLICT(kind,id) DO UPDATE SET payload_json=excluded.payload_json,updated_at=excluded.updated_at`)
        .run(kind, recordId, JSON.stringify(record), now);
    }
    db.prepare('INSERT INTO admin_audit_log(actor_id,action,object_type,object_id,created_at) VALUES(?,?,?,?,?)')
      .run('local-content', method, kind, recordId, now);
    db.exec('COMMIT');
  } catch (error) {
    db.exec('ROLLBACK');
    throw error;
  }
  if (method === 'DELETE') return res.writeHead(204, { 'Cache-Control': 'no-store' }).end();
  if (method === 'POST') res.setHeader('Location', `/admin/api/${kind}/${recordId}`);
  return send(res, method === 'POST' ? 201 : 200, record);
}

function webNewsUrl(value) {
  if (typeof value !== 'string') return '';
  try {
    const url = new URL(value);
    return ['https:', 'http:'].includes(url.protocol) && !url.username && !url.password ? url.href : '';
  } catch {
    return '';
  }
}

async function readRemoteContent(kind, cookie) {
  let response;
  try {
    response = await fetch(`${remoteContentBaseUrl}/admin/api/${kind}`, {
      redirect: 'error',
      signal: AbortSignal.timeout(5_000),
      headers: { 'Accept': 'application/json', 'Cookie': cookie }
    });
  } catch {
    fail(502, 'CONTENT_SOURCE_UNAVAILABLE', 'Панель организатора временно недоступна.');
  }
  return response;
}

async function loadRemoteContent(kind) {
  const cookie = await getContentCookie();
  let response = await readRemoteContent(kind, cookie);
  if (response.status === 401 || response.status === 403) {
    await response.body?.cancel();
    response = await readRemoteContent(kind, await getContentCookie(cookie));
  }
  if (!response.ok) {
    await response.body?.cancel();
    fail(502, 'CONTENT_SOURCE_UNAVAILABLE', 'Не удалось загрузить данные из панели организатора.');
  }
  let payload;
  try { payload = await response.json(); }
  catch { fail(502, 'CONTENT_SOURCE_INVALID', 'Панель организатора вернула некорректный ответ.'); }
  if (!Array.isArray(payload)) fail(502, 'CONTENT_SOURCE_INVALID', 'Панель организатора вернула данные в неизвестном формате.');
  const records = kind === 'posts' ? publishedPosts(payload) : publishedSessions(payload);
  const result = { [kind]: records, fetchedAt: Date.now(), syncedAt: nowIso() };
  remoteContentCache.set(kind, result);
  return result;
}

function fetchRemoteContent(kind, force) {
  const cached = remoteContentCache.get(kind);
  if (!force && cached && Date.now() - cached.fetchedAt < remoteContentCacheTtlMs) return cached;
  if (!remoteContentRequests.has(kind)) {
    remoteContentRequests.set(kind, loadRemoteContent(kind).finally(() => remoteContentRequests.delete(kind)));
  }
  return remoteContentRequests.get(kind);
}
function readProfile(body) {
  const fullName = String(body.fullName || '').trim();
  const organization = String(body.organization || '').trim();
  const positionStatus = String(body.positionStatus || '').trim();
  const category = String(body.category || '').trim();
  const interests = Array.isArray(body.interests) ? [...new Set(body.interests.map(x => String(x).trim()).filter(Boolean))].slice(0, 30) : [];
  const about = String(body.about || '').trim().slice(0, 2000);
  const phone = String(body.phone || '').trim().slice(0, 40);
  const phoneNormalized = normalizePhone(phone);
  const avatarSpecified = Object.hasOwn(body, 'avatarBase64');
  let avatarData = null;
  let avatarMimeType = null;
  if (avatarSpecified && body.avatarBase64 != null && body.avatarBase64 !== '') {
    if (typeof body.avatarBase64 !== 'string' || body.avatarBase64.length > 700_000) fail(413, 'AVATAR_TOO_LARGE', 'Фото должно быть не больше 512 КБ.');
    if (body.avatarMimeType !== 'image/jpeg') fail(400, 'INVALID_AVATAR_TYPE', 'Фото профиля должно быть в формате JPEG.');
    avatarData = Buffer.from(body.avatarBase64, 'base64');
    if (avatarData.length < 4 || avatarData.length > 512 * 1024 || avatarData[0] !== 0xff || avatarData[1] !== 0xd8 || avatarData[avatarData.length - 2] !== 0xff || avatarData[avatarData.length - 1] !== 0xd9 || avatarData.toString('base64') !== body.avatarBase64) fail(400, 'INVALID_AVATAR', 'Не удалось прочитать фото профиля.');
    avatarMimeType = 'image/jpeg';
  }
  if (fullName.length < 2 || fullName.length > 120) fail(400, 'INVALID_PROFILE', 'Укажите имя и фамилию (2–120 символов).');
  if (!organization || organization.length > 180) fail(400, 'INVALID_PROFILE', 'Укажите организацию (до 180 символов).');
  if (!positionStatus || positionStatus.length > 120) fail(400, 'INVALID_PROFILE', 'Укажите должность или статус.');
  if (!categories.has(category)) fail(400, 'INVALID_CATEGORY', 'Выберите категорию участника из списка.');
  if (phone && (phoneNormalized.length < 7 || phoneNormalized.length > 15 || !/^[+0-9().\s-]+$/.test(phone))) fail(400, 'INVALID_PHONE', 'Проверьте формат номера телефона.');
  return { fullName, organization, positionStatus, category, interests, about, phone, phoneNormalized, avatarSpecified, avatarData, avatarMimeType };
}
const server = createServer(async (req, res) => {
  const origin = process.env.NODE_ENV === 'production' ? (process.env.ADMIN_ORIGIN || 'null') : (req.headers.origin || '*');
  res.setHeader('Access-Control-Allow-Origin', origin);
  res.setHeader('Vary', 'Origin');
  res.setHeader('Access-Control-Allow-Headers', 'Content-Type, Authorization');
  res.setHeader('Access-Control-Allow-Methods', 'GET, POST, PUT, DELETE, OPTIONS');
  if (req.method === 'OPTIONS') { res.writeHead(204); return res.end(); }
  try {
    const url = new URL(req.url, 'http://localhost');
    const path = url.pathname.replace(/\/$/, '');
    if (req.method === 'GET' && path === '/health') return send(res, 200, { ok: true, service: 'sirius-api', database: 'sqlite', time: nowIso() });

    const localContentRoute = /^\/admin\/api\/(posts|sessions)(?:\/([A-Za-z0-9_-]{1,128}))?$/.exec(path);
    if (localContentToken && localContentRoute) {
      return await handleLocalContent(req, res, localContentRoute[1], localContentRoute[2]);
    }

    if (req.method === 'POST' && path === '/api/v1/auth/register') {
      const body = await readJson(req); const email = normalizeEmail(body.email); const password = String(body.password || '');
      validateEmail(email);
      if (password.length < 12 || password.length > 128) fail(400, 'WEAK_PASSWORD', 'Пароль должен содержать от 12 до 128 символов.');
      if (!allowedEmail(email)) fail(403, 'EMAIL_NOT_ALLOWED', 'Адреса нет в списке регистрации. Обратитесь к организатору.');
      if (db.prepare("SELECT 1 FROM users WHERE email=? AND account_status='active'").get(email)) fail(409, 'ACCOUNT_EXISTS', 'Аккаунт с таким адресом уже существует. Войдите или восстановите пароль.');
      const { salt, hash } = hashPassword(password);
      db.prepare('INSERT INTO pending_registrations(email,password_salt,password_hash,created_at) VALUES(?,?,?,?) ON CONFLICT(email) DO UPDATE SET password_salt=excluded.password_salt,password_hash=excluded.password_hash,created_at=excluded.created_at').run(email, salt, hash, nowIso());
      const debugCode = await createChallenge(email, 'verify');
      return send(res, 200, { message: 'Код подтверждения отправлен на почту.', ...(debugCode ? { debugCode } : {}) });
    }
    if (req.method === 'POST' && path === '/api/v1/auth/resend-code') {
      const body = await readJson(req); const email = normalizeEmail(body.email); validateEmail(email);
      if (!db.prepare('SELECT 1 FROM pending_registrations WHERE email=?').get(email)) fail(404, 'PENDING_REGISTRATION_NOT_FOUND', 'Начните регистрацию заново.');
      const debugCode = await createChallenge(email, 'verify');
      return send(res, 200, { message: 'Новый код отправлен.', ...(debugCode ? { debugCode } : {}) });
    }
    if (req.method === 'POST' && path === '/api/v1/auth/verify-email') {
      const body = await readJson(req); const email = normalizeEmail(body.email); validateEmail(email); verifyChallenge(email, 'verify', body.code);
      const pending = db.prepare('SELECT * FROM pending_registrations WHERE email=?').get(email);
      if (!pending) fail(400, 'REGISTRATION_EXPIRED', 'Регистрация не найдена. Начните заново.');
      const id = randomBytes(16).toString('hex'); const now = nowIso();
      db.prepare('INSERT INTO users(id,email,password_salt,password_hash,email_verified_at,created_at,updated_at) VALUES(?,?,?,?,?,?,?)').run(id, email, pending.password_salt, pending.password_hash, now, now, now);
      db.prepare('INSERT INTO profiles(user_id,updated_at) VALUES(?,?)').run(id, now);
      db.prepare('DELETE FROM pending_registrations WHERE email=?').run(email);
      const token = newSession(id); const user = db.prepare('SELECT * FROM users WHERE id=?').get(id);
      return send(res, 201, { token, user: bundle(user) });
    }
    if (req.method === 'POST' && path === '/api/v1/auth/login') {
      const body = await readJson(req); const email = normalizeEmail(body.email); const password = String(body.password || ''); validateEmail(email);
      const attemptKey = (req.socket.remoteAddress || 'unknown') + '|' + email; guardLogin(attemptKey);
      const user = db.prepare('SELECT * FROM users WHERE email=?').get(email);
      if (!user || user.account_status !== 'active' || !passwordMatches(password, user.password_salt, user.password_hash)) { recordLoginFailure(attemptKey); fail(401, 'INVALID_CREDENTIALS', 'Не удалось войти. Проверьте почту и пароль.'); }
      clearLoginFailures(attemptKey);
      const token = newSession(user.id); return send(res, 200, { token, user: bundle(user) });
    }
    if (req.method === 'POST' && path === '/api/v1/auth/reset/request') {
      const body = await readJson(req); const email = normalizeEmail(body.email); validateEmail(email);
      const user = db.prepare("SELECT 1 FROM users WHERE email=? AND account_status='active'").get(email);
      let debugCode;
      if (user) debugCode = await createChallenge(email, 'reset');
      return send(res, 200, { message: 'Если адрес зарегистрирован, код восстановления отправлен.', ...(debugCode ? { debugCode } : {}) });
    }
    if (req.method === 'POST' && path === '/api/v1/auth/reset/confirm') {
      const body = await readJson(req); const email = normalizeEmail(body.email); validateEmail(email);
      const password = String(body.newPassword || '');
      if (password.length < 12 || password.length > 128) fail(400, 'WEAK_PASSWORD', 'Пароль должен содержать от 12 до 128 символов.');
      verifyChallenge(email, 'reset', body.code);
      const user = db.prepare("SELECT id FROM users WHERE email=? AND account_status='active'").get(email);
      if (!user) fail(400, 'RESET_NOT_AVAILABLE', 'Восстановление сейчас недоступно.');
      const { salt, hash } = hashPassword(password);
      db.prepare('UPDATE users SET password_salt=?,password_hash=?,updated_at=? WHERE id=?').run(salt, hash, nowIso(), user.id);
      db.prepare('DELETE FROM sessions WHERE user_id=?').run(user.id);
      return send(res, 200, { message: 'Пароль изменён. Войдите с новым паролем.' });
    }

    if (req.method === 'GET' && path === '/api/v1/participants') {
      const auth = getAuth(req);
      const rows = db.prepare(`SELECT u.id,p.full_name,p.organization,p.position_status,p.category,p.interests_json,p.about,p.avatar_data,p.avatar_mime_type
        FROM users u JOIN profiles p ON p.user_id=u.id
        WHERE u.account_status='active' AND p.completed=1 AND u.id<>?
        ORDER BY p.full_name COLLATE NOCASE`).all(auth.id);
      return send(res, 200, { participants: rows.map(person => ({
        id: person.id, fullName: person.full_name, organization: person.organization,
        positionStatus: person.position_status, category: person.category,
        interests: JSON.parse(person.interests_json), about: person.about,
        avatarBase64: person.avatar_data ? Buffer.from(person.avatar_data).toString('base64') : null,
        avatarMimeType: person.avatar_mime_type || null
      })) });
    }

    if (req.method === 'GET' && ['/api/v1/news', '/api/v1/program'].includes(path)) {
      getAuth(req);
      const kind = path === '/api/v1/news' ? 'posts' : 'sessions';
      if (!remoteContentAdminCode && localContentToken) {
        const local = listLocalContent(kind);
        return send(res, 200, kind === 'posts' ? { posts: publishedPosts(local), syncedAt: nowIso() } : { sessions: local });
      }
      const result = await fetchRemoteContent(kind, url.searchParams.get('refresh') === '1');
      return send(res, 200, { [kind]: result[kind], syncedAt: result.syncedAt });
    }

    if (req.method === 'POST' && path === '/api/v1/venue/route') {
      getAuth(req);
      const body = await readJson(req, 2048);
      const result = await makeVenueRoute(venueRouting, body);
      return send(res, 200, result);
    }

    if (path.startsWith('/api/v1/users/me')) {
      const auth = getAuth(req);
      if (req.method === 'GET' && path === '/api/v1/users/me') return send(res, 200, { user: bundle(db.prepare('SELECT * FROM users WHERE id=?').get(auth.id)) });
      if (req.method === 'PUT' && path === '/api/v1/users/me/profile') {
        const profile = readProfile(await readJson(req, 768 * 1024)); const now = nowIso();
        const existing = db.prepare('SELECT avatar_data,avatar_mime_type FROM profiles WHERE user_id=?').get(auth.id);
        const avatarData = profile.avatarSpecified ? profile.avatarData : existing?.avatar_data ?? null;
        const avatarMimeType = profile.avatarSpecified ? profile.avatarMimeType : existing?.avatar_mime_type ?? null;
        if (profile.phoneNormalized) {
          const duplicatePhone = db.prepare('SELECT 1 FROM profiles WHERE phone_normalized=? AND user_id<>?').get(profile.phoneNormalized, auth.id);
          if (duplicatePhone) fail(409, 'PHONE_TAKEN', 'Этот номер уже используется в другом профиле.');
        }
        db.prepare(`INSERT INTO profiles(user_id,full_name,organization,position_status,category,interests_json,about,phone,phone_normalized,avatar_data,avatar_mime_type,completed,updated_at)
          VALUES(?,?,?,?,?,?,?,?,?,?,?,1,?) ON CONFLICT(user_id) DO UPDATE SET full_name=excluded.full_name,organization=excluded.organization,
          position_status=excluded.position_status,category=excluded.category,interests_json=excluded.interests_json,about=excluded.about,
          phone=excluded.phone,phone_normalized=excluded.phone_normalized,
          avatar_data=excluded.avatar_data,avatar_mime_type=excluded.avatar_mime_type,completed=1,updated_at=excluded.updated_at`)
          .run(auth.id, profile.fullName, profile.organization, profile.positionStatus, profile.category, JSON.stringify(profile.interests), profile.about, profile.phone, profile.phoneNormalized, avatarData, avatarMimeType, now);
        db.prepare('UPDATE users SET updated_at=? WHERE id=?').run(now, auth.id);
        return send(res, 200, { user: bundle(db.prepare('SELECT * FROM users WHERE id=?').get(auth.id)) });
      }
      if (req.method === 'POST' && path === '/api/v1/users/me/delete') {
        const replacementEmail = `deleted+${auth.id}@invalid.local`;
        db.prepare('DELETE FROM email_challenges WHERE email=?').run(auth.email);
        db.prepare('DELETE FROM pending_registrations WHERE email=?').run(auth.email);
        db.prepare('UPDATE users SET email=?,account_status=\'deleted\',updated_at=? WHERE id=?').run(replacementEmail, nowIso(), auth.id);
        db.prepare('DELETE FROM profiles WHERE user_id=?').run(auth.id);
        db.prepare('DELETE FROM sessions WHERE user_id=?').run(auth.id);
        return send(res, 200, { message: 'Учётная запись и профиль удалены.' });
      }
    }
    if (req.method === 'POST' && path === '/api/v1/auth/logout') {
      const auth = getAuth(req); db.prepare('DELETE FROM sessions WHERE token_hash=?').run(digest(auth.token));
      return send(res, 200, { message: 'Сеанс завершён.' });
    }
    fail(404, 'NOT_FOUND', 'Метод не найден.');
  } catch (error) {
    const expected = error instanceof HttpError || error instanceof VenueRouteError;
    const status = expected ? error.status : 500;
    const code = expected ? error.code : 'INTERNAL_ERROR';
    const message = expected ? error.message : 'Внутренняя ошибка сервера.';
    if (status === 500) console.error(error);
    return send(res, status, { error: { code, message } });
  }
});

const host = process.env.HOST || '0.0.0.0';
const port = Number(process.env.PORT || 8080);
server.listen(port, host, () => console.log(`Sirius API listening on ${host}:${port}; open http://localhost:${port}/health in a browser; Android emulator API: http://10.0.2.2:${port}/api/v1/; SQLite: ${dbPath}`));
process.on('SIGINT', () => { server.close(); db.close(); process.exit(0); });
process.on('SIGTERM', () => { server.close(); db.close(); process.exit(0); });
