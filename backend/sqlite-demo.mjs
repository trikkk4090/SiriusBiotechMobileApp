import { productionStorage, applyDeletions, logDeletion, dailyBackups } from './storage.mjs';
import { mediaLimit, validateAvatar, validateMedia, checkQuota } from './media.mjs';
import { createAdmission } from './admission.mjs';
import { createLimits } from './limits.mjs';
import { createServer } from 'node:http';
import { randomBytes, randomInt, randomUUID, scryptSync, timingSafeEqual, createHash } from 'node:crypto';
import { DatabaseSync } from 'node:sqlite';
import { mkdirSync, readFileSync } from 'node:fs';
import { dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { loadVenueRouting, makeVenueRoute, VenueRouteError } from './venue-routing.mjs';
import { createMeetingService } from './meetings.mjs';
import { demoPush } from './demo/push.mjs';
import { createRecommendations } from './recommendations.mjs';
import { mailer as smtpMailer } from './mail.mjs';

const root = dirname(fileURLToPath(import.meta.url));
const demo = process.env.SIRIUS_DEMO === 'true' ? await import('./demo/stand.mjs') : null;
if (demo && (process.env.NODE_ENV !== 'development' || !process.env.SIRIUS_DB_PATH ||
    !process.env.SIRIUS_LOCAL_CONTENT_TOKEN || process.env.SIRIUS_CONTENT_ADMIN_CODE)) {
  throw new Error('Demo requires development mode, a separate database and local content only.');
}
const development = process.env.NODE_ENV === 'development';
const localInbox = Boolean(demo) || (development && process.env.SIRIUS_LOCAL_INBOX === 'true');
const webAdmin = Boolean(demo) || (development && process.env.SIRIUS_WEB_ADMIN === 'true');
const localTools = localInbox || webAdmin ? await import('./demo/stand.mjs') : null;
const mailer = localInbox ? localTools.demoMailer(Boolean(demo)) : smtpMailer;
const dbPath = resolve(process.env.SIRIUS_DB_PATH || `${root}/data/sirius-dev.sqlite`);
const storage = productionStorage(dbPath);
mkdirSync(dirname(dbPath), { recursive: true });
const db = new DatabaseSync(dbPath);
const venueRouting = loadVenueRouting();
db.exec(`
PRAGMA temp_store = MEMORY;
PRAGMA secure_delete = ON;
PRAGMA foreign_keys = ON;
PRAGMA busy_timeout = 5000;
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
CREATE TEMP VIEW active_profiles AS SELECT p.* FROM profiles p
  JOIN users u ON u.id=p.user_id WHERE u.account_status='active' AND p.completed=1;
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
CREATE TABLE IF NOT EXISTS program_favorites (
  user_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  session_id TEXT NOT NULL,
  PRIMARY KEY(user_id, session_id)
);
CREATE TABLE IF NOT EXISTS chat_messages (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  sender_id TEXT NOT NULL REFERENCES users(id),
  recipient_id TEXT NOT NULL REFERENCES users(id),
  client_id TEXT NOT NULL,
  body TEXT NOT NULL,
  sent_at TEXT NOT NULL,
  edited_at TEXT,
  deleted_at TEXT,
  original_body_hash TEXT,
  CHECK(sender_id <> recipient_id),
  UNIQUE(sender_id, client_id)
);
CREATE INDEX IF NOT EXISTS idx_chat_sender ON chat_messages(sender_id, id);
CREATE INDEX IF NOT EXISTS idx_chat_recipient ON chat_messages(recipient_id, id);
CREATE TABLE IF NOT EXISTS chat_media (
  message_id INTEGER PRIMARY KEY REFERENCES chat_messages(id) ON DELETE CASCADE,
  mime_type TEXT NOT NULL,
  content_hash TEXT NOT NULL,
  content BLOB NOT NULL
);
CREATE TABLE IF NOT EXISTS chat_changes (
  revision INTEGER PRIMARY KEY AUTOINCREMENT,
  message_id INTEGER NOT NULL UNIQUE REFERENCES chat_messages(id) ON DELETE CASCADE
);
CREATE INDEX IF NOT EXISTS idx_sessions_user ON sessions(user_id);
CREATE INDEX IF NOT EXISTS idx_users_status ON users(account_status);
`);

const chatColumns = new Set(db.prepare('PRAGMA table_info(chat_messages)').all().map(column => column.name));
for (const column of ['edited_at', 'deleted_at', 'original_body_hash']) {
  if (!chatColumns.has(column)) db.exec(`ALTER TABLE chat_messages ADD COLUMN ${column} TEXT`);
}
db.exec(`INSERT OR IGNORE INTO chat_changes(message_id)
  SELECT m.id FROM chat_messages m LEFT JOIN chat_changes c ON c.message_id=m.id
  WHERE c.message_id IS NULL ORDER BY m.id`);

const profileColumns = new Set(db.prepare('PRAGMA table_info(profiles)').all().map(column => column.name));
if (!profileColumns.has('avatar_data')) db.exec('ALTER TABLE profiles ADD COLUMN avatar_data BLOB');
if (!profileColumns.has('avatar_mime_type')) db.exec('ALTER TABLE profiles ADD COLUMN avatar_mime_type TEXT');
if (!profileColumns.has('phone')) db.exec("ALTER TABLE profiles ADD COLUMN phone TEXT NOT NULL DEFAULT ''");
if (!profileColumns.has('phone_normalized')) db.exec("ALTER TABLE profiles ADD COLUMN phone_normalized TEXT NOT NULL DEFAULT ''");
for (const column of ['email_visibility', 'phone_visibility']) {
  if (!profileColumns.has(column)) {
    db.exec(`ALTER TABLE profiles ADD COLUMN ${column} TEXT NOT NULL DEFAULT 'nobody'
      CHECK (${column} IN ('everyone', 'meeting', 'nobody'))`);
  }
}
if (profileColumns.has('user_tag')) {
  db.exec('DROP INDEX IF EXISTS idx_profiles_user_tag_unique');
  db.exec('ALTER TABLE profiles DROP COLUMN user_tag');
}
db.exec("CREATE UNIQUE INDEX IF NOT EXISTS idx_profiles_phone_unique ON profiles(phone_normalized) WHERE phone_normalized <> '';");
const nowIso = () => new Date().toISOString();
const digest = value => createHash('sha256').update(value).digest('hex');
if (process.env.NODE_ENV === 'production' && !process.env.CHALLENGE_PEPPER) throw new Error('CHALLENGE_PEPPER must be configured in production.');
const remoteContentAdminCode = process.env.SIRIUS_CONTENT_ADMIN_CODE || '';
const remoteContentBaseUrl = remoteContentAdminCode ? contentPanelBaseUrl() : null;
const localOperators = new Map();
function registerOperator(id, role, hash) {
  if (!/^[a-zA-Z0-9._-]{1,80}$/.test(id) || !['editor', 'reader'].includes(role) ||
      !/^[a-f0-9]{64}$/.test(hash) || localOperators.has(hash)) throw Error('Invalid operator configuration');
  localOperators.set(hash, { id, role });
}
if (development && process.env.SIRIUS_CONTENT_OPERATORS_FILE) {
  const accounts = JSON.parse(readFileSync(process.env.SIRIUS_CONTENT_OPERATORS_FILE, 'utf8'));
  for (const [id, config] of Object.entries(accounts)) registerOperator(id, config.role, config.sha256);
  if (!localOperators.size) throw Error('Empty operator list');
} else if (development && process.env.SIRIUS_LOCAL_CONTENT_TOKEN) {
  // Single-operator development or isolated demo. Derive the principal from the verified credential.
  const hash = digest(process.env.SIRIUS_LOCAL_CONTENT_TOKEN);
  registerOperator('dev-' + hash.slice(0, 24), 'editor', hash);
}
const remoteContentCacheTtlMs = Math.max(5_000, Number(process.env.SIRIUS_CONTENT_CACHE_TTL_MS) || 30_000);
let remoteContentCookie = '';
let remoteContentLogin;
let panelLoginPause;
const manualRefreshInterval = 5_000;
const remoteContentCache = new Map();
const remoteContentRequests = new Map();
const passwordOptions = { N: 2 ** 15, r: 8, p: 3, maxmem: 64 * 1024 * 1024 };
const hashPassword = password => {
  const salt = randomBytes(16).toString('hex');
  return { salt, hash: 'v2:' + scryptSync(password, salt, 64, passwordOptions).toString('hex') };
};
const challengePepper = demo ? demo.prepareStand(db, hashPassword) : (process.env.CHALLENGE_PEPPER || 'local-only-pepper');
const challengeDigest = value => createHash('sha256').update(challengePepper + ':' + value).digest('hex');
const passwordMatches = (password, salt, expectedHex) => {
  const modern = expectedHex.startsWith('v2:');
  const actual = scryptSync(password, salt, 64, modern ? passwordOptions : {});
  const expected = Buffer.from(modern ? expectedHex.slice(3) : expectedHex, 'hex');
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
const meetings = createMeetingService(db, fail);
const push = demoPush(db, getAuth, send, fail);
let catalogRevision = randomUUID();
const catalogWaiters = new Set();
function catalogChanged() {
  catalogRevision = randomUUID();
  for (const finish of catalogWaiters) finish();
}
function waitForCatalog(res) {
  return new Promise(resolve => {
    const timer = setTimeout(finish, 15_000);
    function finish() {
      clearTimeout(timer);
      catalogWaiters.delete(finish);
      res.off('close', finish);
      resolve();
    }
    res.once('close', finish);
    catalogWaiters.add(finish);
  });
}
const limits = createLimits(db, fail, digest);
if (storage) applyDeletions(db, storage.ledger);
let recommendations;
const allowedEmail = createAdmission(db, meetings, fail, () => {
  recommendations?.refresh();
  catalogChanged();
});
recommendations = createRecommendations(db, catalogChanged);
// Local imports can commit through another SQLite connection without touching the API.
const versionQuery = db.prepare('PRAGMA data_version');
let dataVersion = versionQuery.get().data_version;
setInterval(() => {
  if (!catalogWaiters.size) return;
  const version = versionQuery.get().data_version;
  if (version !== dataVersion) {
    dataVersion = version;
    catalogChanged();
  }
}, 1000).unref();
function send(res, status, payload) {
  res.writeHead(status, { 'Content-Type': 'application/json; charset=utf-8', 'Cache-Control': 'no-store' });
  res.end(JSON.stringify(payload));
}
function sendError(res, error) {
  const expected = error instanceof HttpError || error instanceof VenueRouteError;
  const status = expected ? error.status : 500;
  const code = expected ? error.code : 'INTERNAL_ERROR';
  const message = expected ? error.message : 'Внутренняя ошибка сервера.';
  if (status === 500) console.error('Internal request error');
  return send(res, status, { error: { code, message } });
}
async function readBody(req, maxBytes) {
  if (Number(req.headers['content-length']) > maxBytes) {
    req.resume();
    fail(413, 'BODY_TOO_LARGE', 'Запрос слишком большой.');
  }
  const chunks = [];
  let size = 0;
  for await (const chunk of req.iterator({ destroyOnReturn: false })) {
    size += chunk.length;
    if (size > maxBytes) {
      req.resume();
      fail(413, 'BODY_TOO_LARGE', 'Запрос слишком большой.');
    }
    chunks.push(chunk);
  }
  return Buffer.concat(chunks, size);
}
async function readJson(req, maxBytes = 64 * 1024) {
  const raw = (await readBody(req, maxBytes)).toString('utf8');
  try { return raw ? JSON.parse(raw) : {}; }
  catch { fail(400, 'INVALID_JSON', 'Не удалось прочитать данные запроса.'); }
}
function normalizeEmail(value) { return String(value || '').trim().toLowerCase(); }
function validateEmail(email) {
  if (email.length > 254 || /[,;<>":()\\\x00-\x1f]/.test(email) || !/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email)) fail(400, 'INVALID_EMAIL', 'Введите корректный адрес электронной почты.');
}
function requireAdmission(email) {
  if (!allowedEmail(email)) fail(403, 'EMAIL_NOT_ALLOWED', 'Адреса нет в списке регистрации. Обратитесь к организатору.');
}
const sending = new Set();
async function createChallenge(req, email, purpose, password) {
  const key = purpose + ':' + email;
  const previous = db.prepare('SELECT sent_at FROM email_challenges WHERE email=? AND purpose=?').get(email, purpose);
  if (sending.has(key) || (previous && Date.now() - previous.sent_at < 60_000))
    fail(429, 'RESEND_TOO_SOON', 'Повторная отправка кода будет доступна через минуту.');
  if (sending.size >= 8) fail(429, 'MAIL_RATE_LIMITED', 'Слишком много запросов. Попробуйте позже.');
  limits.mail(req, email, purpose);
  const registration = password && hashPassword(password);
  if (!mailer.configured) fail(503, 'MAILER_NOT_CONFIGURED', 'Отправка почты не настроена.');
  const code = String(randomInt(100000, 1_000_000));
  sending.add(key);
  try {
    await mailer.send(email, purpose, code);
  } catch {
    fail(503, 'MAIL_DELIVERY_FAILED', 'Не удалось отправить письмо. Попробуйте позже.');
  } finally {
    sending.delete(key);
  }
  requireAdmission(email);
  // Only replace the old code and pending password after SMTP accepts the message.
  db.exec('BEGIN IMMEDIATE');
  try {
    if (registration) {
      db.prepare(`INSERT INTO pending_registrations(email,password_salt,password_hash,created_at) VALUES(?,?,?,?)
        ON CONFLICT(email) DO UPDATE SET password_salt=excluded.password_salt,password_hash=excluded.password_hash,created_at=excluded.created_at`)
        .run(email, registration.salt, registration.hash, nowIso());
    }
    const sent = Date.now();
    db.prepare(`INSERT INTO email_challenges(email,purpose,code_hash,expires_at,attempts,sent_at)
      VALUES(?,?,?,?,0,?) ON CONFLICT(email,purpose) DO UPDATE SET code_hash=excluded.code_hash,
      expires_at=excluded.expires_at,attempts=0,sent_at=excluded.sent_at`)
      .run(email, purpose, challengeDigest(code), sent + 10 * 60_000, sent);
    db.exec('COMMIT');
  } catch (err) {
    db.exec('ROLLBACK');
    throw err;
  }
}
function verifyChallenge(email, purpose, code) {
  if (sending.has(purpose + ':' + email)) fail(409, 'SENDING_CODE', 'Дождитесь отправки нового кода.');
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
function getAuth(req, { requireProfile = true, renew = true } = {}) {
  const token = /^Bearer (.+)$/i.exec(req.headers.authorization || '')?.[1];
  if (!token) fail(401, 'AUTH_REQUIRED', 'Войдите в аккаунт.');
  const row = db.prepare(`SELECT u.id,u.email,u.account_status,p.completed FROM sessions s JOIN users u ON u.id=s.user_id
    LEFT JOIN profiles p ON p.user_id=u.id
    WHERE s.token_hash=? AND s.expires_at>?`).get(digest(token), Date.now());
  if (!row || row.account_status !== 'active') fail(401, 'SESSION_EXPIRED', 'Сеанс завершён. Войдите снова.');
  if (!allowedEmail(row.email)) fail(401, 'SESSION_EXPIRED', 'Доступ отозван. Обратитесь к организатору.');
  if (requireProfile && !row.completed) fail(403, 'PROFILE_REQUIRED', 'Сначала заполните анкету участника.');
  if (renew) db.prepare('UPDATE sessions SET expires_at=? WHERE token_hash=?').run(Date.now() + 30 * 86400000, digest(token));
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
      emailVisibility: profile.email_visibility, phoneVisibility: profile.phone_visibility,
      avatarBase64: profile.avatar_data ? Buffer.from(profile.avatar_data).toString('base64') : null,
      avatarMimeType: profile.avatar_mime_type || null
    } : null
  };
}

const chatPageSize = 100;

const chatMediaTypes = new Set([
  'image/jpeg', 'image/png', 'image/webp',
  'video/mp4', 'video/webm',
  'audio/mpeg', 'audio/mp4', 'audio/aac', 'audio/ogg', 'audio/wav', 'audio/webm',
]);
const chatPage = db.prepare(`
  WITH page AS (
    SELECT * FROM (
      SELECT id, sender_id, recipient_id AS peer_id, body, sent_at
      FROM chat_messages WHERE sender_id=? AND id>? AND deleted_at IS NULL
      UNION ALL
      SELECT id, sender_id, sender_id AS peer_id, body, sent_at
      FROM chat_messages WHERE recipient_id=? AND id>? AND deleted_at IS NULL
    ) ORDER BY id LIMIT ?
  )
  SELECT page.*, p.full_name, p.organization, p.avatar_data IS NOT NULL AS has_avatar, media.mime_type, change.revision
  FROM page LEFT JOIN active_profiles p ON p.user_id=page.peer_id
  LEFT JOIN chat_media media ON media.message_id=page.id
  JOIN chat_changes change ON change.message_id=page.id
  ORDER BY page.id
`);
const changedChatMessages = db.prepare(`
  SELECT m.id, m.sender_id, m.body, m.sent_at, m.edited_at, m.deleted_at, c.revision,
    p.full_name, p.organization, p.avatar_data IS NOT NULL AS has_avatar,
    CASE WHEN m.sender_id=? THEN m.recipient_id ELSE m.sender_id END AS peer_id, media.mime_type
  FROM chat_changes c
  JOIN chat_messages m ON m.id=c.message_id
  LEFT JOIN active_profiles p ON p.user_id=CASE WHEN m.sender_id=? THEN m.recipient_id ELSE m.sender_id END
  LEFT JOIN chat_media media ON media.message_id=m.id
  WHERE c.revision>? AND c.revision<=? AND (m.sender_id=? OR m.recipient_id=?)
  ORDER BY c.revision LIMIT ?`);
const recordChatChange = db.prepare('INSERT OR REPLACE INTO chat_changes(message_id) VALUES(?)');
const chatRevision = db.prepare('SELECT revision FROM chat_changes WHERE message_id=?');
function writeChatChange(work) {
  db.exec('BEGIN IMMEDIATE');
  try {
    const result = work();
    db.exec('COMMIT');
    return result;
  } catch (error) {
    db.exec('ROLLBACK');
    throw error;
  }
}

function chatMessage(row) {
  return {
    id: row.id, senderId: row.sender_id, text: row.body, sentAt: row.sent_at,
    ...(row.mime_type ? { mediaType: row.mime_type } : {}),
    ...(row.edited_at ? { editedAt: row.edited_at } : {}),
    ...(row.deleted_at ? { deleted: true } : {}),
    revision: row.revision,
    peer: {
      id: row.peer_id, fullName: row.full_name || 'Участник недоступен',
      organization: row.organization || '', hasAvatar: Boolean(row.has_avatar),
    },
  };
}

function contentPanelBaseUrl() {
  const configError = 'SIRIUS_CONTENT_BASE_URL must use HTTPS without credentials, a query, or a fragment (HTTP loopback is allowed in development).';
  const url = URL.parse(process.env.SIRIUS_CONTENT_BASE_URL || '');
  if (!url) throw new Error(configError);
  const localHttp = process.env.NODE_ENV === 'development' && url.protocol === 'http:' &&
    ['127.0.0.1', '[::1]'].includes(url.hostname);
  if ((!localHttp && url.protocol !== 'https:') || url.username || url.password || url.search || url.hash) {
    throw new Error(configError);
  }
  // Accept either the base URL or the address shown on the organizer login page.
  const basePath = url.pathname.replace(/\/+$/, '').replace(/\/admin(?:\/login)?$/, '');
  return `${url.origin}${basePath}`;
}

function panelConnectionFailed(error) {
  const code = error.cause?.code;
  if (typeof code === 'string' && /^[A-Z0-9_]+$/.test(code) && /CERT|TLS|SSL|ISSUER|SELF_SIGNED/.test(code)) {
    console.error(`Content panel TLS certificate verification failed: ${code}`);
  }
  fail(502, 'CONTENT_SOURCE_UNAVAILABLE', 'Панель организатора временно недоступна.');
}

function panelAuthFailed(reason, message) {
  remoteContentCookie = '';
  if (!panelLoginPause || Date.now() >= panelLoginPause.until) {
    console.error(`Content panel authentication failed: ${reason}. Login paused for 30 seconds.`);
  }
  panelLoginPause = { until: Date.now() + 30_000, message };
  fail(502, 'CONTENT_SOURCE_AUTH_FAILED', message);
}

async function loginToContentPanel() {
  if (!remoteContentAdminCode) {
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
  } catch (error) {
    panelConnectionFailed(error);
  }
  await response.body?.cancel();
  if (!response.ok) {
    let message = 'Не удалось войти в панель организатора. Проверьте журнал сервера.';
    if (response.status === 401 || response.status === 403) {
      message = 'Панель отклонила вход. Проверьте код организатора и его доступ.';
    } else if (response.status === 404 || response.status === 405) {
      message = 'По настроенному адресу не найден вход в панель. Проверьте адрес в настройках сервера.';
    }
    panelAuthFailed(`login returned HTTP ${response.status}`, message);
  }
  const cookie = response.headers.getSetCookie().map(value => value.split(';', 1)[0]).filter(Boolean).join('; ');
  if (!cookie) panelAuthFailed('login returned no session cookie', 'Панель не выдала сеанс. Проверьте адрес панели и код организатора.');
  return cookie;
}

async function getContentCookie(rejectedCookie) {
  if (panelLoginPause && Date.now() < panelLoginPause.until) {
    fail(502, 'CONTENT_SOURCE_AUTH_FAILED', panelLoginPause.message);
  }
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
      label: String(row.label || '').trim()
    }))
    .filter(row => row.title);
}

function publishedSessions(payload, allowUnlabelled = false) {
  return payload.filter(row => {
    if (!row) return false;
    const status = row.label || row.status;
    return status === 'PUBLISHED' || /^ADAPTED\d{4}$/.test(status) || (allowUnlabelled && !status);
  }).map(row => {
    const speakers = Array.isArray(row.speakers) ? row.speakers : [];
    return {
      id: String(row.id ?? '').trim(),
      title: String(row.title ?? '').trim(),
      date: String(row.date ?? '').trim(),
      startTime: String(row.startTime ?? row.start_time ?? '').trim(),
      endTime: String(row.endTime ?? row.end_time ?? '').trim(),
      room: String(row.room ?? '').trim(),
      description: String(row.description ?? '').trim(),
      speakers: [...new Set(speakers.map(speaker =>
        String((typeof speaker === 'string' ? speaker : speaker?.name) ?? '').trim()).filter(Boolean))],
      speaker: String(row.speaker ?? '').trim(),
    };
  }).filter(row => row.id && row.title && /^\d{4}-\d{2}-\d{2}$/.test(row.date));
}

function listLocalContent(kind) {
  return db.prepare('SELECT payload_json FROM local_content WHERE kind=? ORDER BY rowid DESC')
    .all(kind).map(row => JSON.parse(row.payload_json));
}

async function handleLocalContent(req, res, kind, id) {
  const token = /^Bearer (.+)$/i.exec(req.headers.authorization || '')?.[1];
  const actor = token && localOperators.get(digest(token));
  if (!actor) {
    fail(401, 'ADMIN_AUTH_REQUIRED', 'Нужен локальный административный токен.');
  }

  const method = req.method;
  if (method !== 'GET' && actor.role !== 'editor') fail(403, 'ADMIN_FORBIDDEN', 'Недостаточно прав.');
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
      .run(actor.id, method, kind, recordId, now);
    db.exec('COMMIT');
  } catch (error) {
    db.exec('ROLLBACK');
    throw error;
  }
  if (method === 'DELETE') return res.writeHead(204, { 'Cache-Control': 'no-store' }).end();
  if (method === 'POST') res.setHeader('Location', `/admin/api/${kind}/${recordId}`);
  return send(res, method === 'POST' ? 201 : 200, record);
}

function startLocalContentServer() {
  const server = createServer(async (req, res) => {
    try {
      const path = new URL(req.url, 'http://127.0.0.1').pathname;
      if (webAdmin && localTools.serveAdmin(req, res, path)) return;
      const match = /^\/admin\/api\/(posts|sessions)(?:\/([A-Za-z0-9_-]{1,128}))?\/?$/.exec(path);
      if (!match) fail(404, 'NOT_FOUND', 'Метод не найден.');
      await handleLocalContent(req, res, match[1], match[2]);
    } catch (error) {
      sendError(res, error);
    }
  });
  const adminHost = webAdmin && process.env.SIRIUS_LOCAL_CONTENT_HOST || '127.0.0.1';
  server.listen(Number(process.env.SIRIUS_LOCAL_CONTENT_PORT || 8081), adminHost, () => {
    console.log(`Local content admin API listening on http://127.0.0.1:${server.address().port}/admin/api/`);
  });
}

async function readRemoteContent(kind, cookie) {
  let response;
  try {
    response = await fetch(`${remoteContentBaseUrl}/admin/api/${kind}`, {
      redirect: 'error',
      signal: AbortSignal.timeout(5_000),
      headers: { 'Accept': 'application/json', 'Cookie': cookie }
    });
  } catch (error) {
    panelConnectionFailed(error);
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
    if (response.status === 401 || response.status === 403) {
      panelAuthFailed(`reading content returned HTTP ${response.status}`, 'Сеанс панели не даёт доступа к контенту. Проверьте права кода организатора.');
    }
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
  const maxAge = force ? manualRefreshInterval : remoteContentCacheTtlMs;
  if (cached && Date.now() - cached.fetchedAt < maxAge) return cached;
  if (!remoteContentRequests.has(kind)) {
    remoteContentRequests.set(kind, loadRemoteContent(kind).finally(() => remoteContentRequests.delete(kind)));
  }
  return remoteContentRequests.get(kind);
}
async function publishedContent(kind, force = false) {
  if (!remoteContentAdminCode && localOperators.size) {
    const local = listLocalContent(kind);
    return kind === 'posts'
      ? { posts: publishedPosts(local), syncedAt: nowIso() }
      : { sessions: publishedSessions(local, true) };
  }
  const result = await fetchRemoteContent(kind, force);
  return { [kind]: result[kind], syncedAt: result.syncedAt };
}

function favoriteIds(userId) {
  return db.prepare('SELECT session_id FROM program_favorites WHERE user_id=? ORDER BY session_id')
    .all(userId).map(row => row.session_id);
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
  try {
    const url = new URL(req.url, 'http://localhost');
    const path = url.pathname.replace(/\/$/, '');
    if (req.method === 'OPTIONS' && (path === '/health' || path.startsWith('/api/v1/'))) {
      res.writeHead(204);
      return res.end();
    }
    if (req.method === 'GET' && path === '/health') return send(res, 200, {
      ok: true, service: 'sirius-api', database: 'sqlite', time: nowIso(),
      model: recommendations.status(), smtpConfigured: smtpMailer.configured,
      ...(demo && { demo: true, mail: 'mailpit' }),
      ...(!demo && { mail: localInbox ? 'mailpit' : 'smtp', content: remoteContentAdminCode ? 'panel' : localOperators.size ? 'local' : 'none' }),
    });
    if (req.method === 'GET' && path === '/api/v1/push') return await push(req,res,url);
    if (req.method === 'GET' && path === '/api/v1/recommendations') {
      return send(res, 200, recommendations.forUser(getAuth(req).id));
    }

    if (req.method === 'POST' && path === '/api/v1/auth/register') {
      const body = await readJson(req); const email = normalizeEmail(body.email); const password = String(body.password || '');
      validateEmail(email);
      if (password.length < 12 || password.length > 128) fail(400, 'WEAK_PASSWORD', 'Пароль должен содержать от 12 до 128 символов.');
      requireAdmission(email);
      if (db.prepare("SELECT 1 FROM users WHERE email=? AND account_status='active'").get(email)) fail(409, 'ACCOUNT_EXISTS', 'Аккаунт с таким адресом уже существует. Войдите или восстановите пароль.');
      await createChallenge(req, email, 'verify', password);
      return send(res, 200, { message: localInbox ? 'Код подтверждения в Mailpit на компьютере.' : 'Код подтверждения отправлен на почту.' });
    }
    if (req.method === 'POST' && path === '/api/v1/auth/resend-code') {
      const body = await readJson(req); const email = normalizeEmail(body.email); validateEmail(email);
      requireAdmission(email);
      if (!db.prepare('SELECT 1 FROM pending_registrations WHERE email=?').get(email)) fail(404, 'PENDING_REGISTRATION_NOT_FOUND', 'Начните регистрацию заново.');
      await createChallenge(req, email, 'verify');
      return send(res, 200, { message: 'Новый код отправлен.' });
    }
    if (req.method === 'POST' && path === '/api/v1/auth/verify-email') {
      const body = await readJson(req); const email = normalizeEmail(body.email); validateEmail(email);
      requireAdmission(email);
      verifyChallenge(email, 'verify', body.code);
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
      requireAdmission(email);
      let user;
      limits.password(req, email, () => {
        user = db.prepare("SELECT * FROM users WHERE email=? AND account_status='active'").get(email);
        if (!user || !passwordMatches(password, user.password_salt, user.password_hash)) return false;
        if (!user.password_hash.startsWith('v2:')) {
          const { salt, hash } = hashPassword(password);
          db.prepare('UPDATE users SET password_salt=?,password_hash=? WHERE id=?').run(salt, hash, user.id);
        }
        return true;
      }, 401);
      const token = newSession(user.id); return send(res, 200, { token, user: bundle(user) });
    }
    if (req.method === 'POST' && path === '/api/v1/auth/reset/request') {
      const body = await readJson(req); const email = normalizeEmail(body.email); validateEmail(email);
      // Complete the public response independently of SMTP, quota and account state.
      setImmediate(async () => {
        try {
          if (allowedEmail(email) && db.prepare("SELECT 1 FROM users WHERE email=? AND account_status='active'").get(email))
            await createChallenge(req, email, 'reset');
        } catch (error) {
          console.warn('Reset delivery skipped:', error instanceof HttpError ? error.code : 'INTERNAL_ERROR');
        }
      });
      return send(res, 200, { message: 'Если адрес зарегистрирован, код восстановления отправлен.' });
    }
    if (req.method === 'POST' && path === '/api/v1/auth/reset/confirm') {
      const body = await readJson(req); const email = normalizeEmail(body.email); validateEmail(email);
      const password = String(body.newPassword || '');
      if (password.length < 12 || password.length > 128) fail(400, 'WEAK_PASSWORD', 'Пароль должен содержать от 12 до 128 символов.');
      requireAdmission(email);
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
      const live = url.searchParams.get('live') === '1';
      const since = url.searchParams.get('since');
      if (live && since === catalogRevision) {
        await waitForCatalog(res);
        if (res.destroyed) return;
        getAuth(req);
        if (since === catalogRevision) return send(res, 200, { unchanged: true, revision: catalogRevision });
      }
      const compact = live || url.searchParams.get('avatars') === 'lazy';
      const avatarColumns = compact ? 'p.avatar_data IS NOT NULL AS has_avatar' : 'p.avatar_data,p.avatar_mime_type';
      const rows = db.prepare(`SELECT u.id,p.full_name,p.organization,p.position_status,p.category,p.interests_json,p.about,p.updated_at,${avatarColumns}
        FROM users u JOIN profiles p ON p.user_id=u.id
        WHERE u.account_status='active' AND p.completed=1 AND u.id<>?
        ORDER BY p.full_name COLLATE NOCASE`).all(auth.id);
      const snapshot = live ? {
        revision: catalogRevision, total: rows.length + 1, ...recommendations.forUser(auth.id),
      } : {};
      return send(res, 200, { ...snapshot, participants: rows.map(person => ({
        id: person.id, fullName: person.full_name, organization: person.organization,
        positionStatus: person.position_status, category: person.category,
        interests: JSON.parse(person.interests_json), about: person.about,
        ...(live ? { updatedAt: person.updated_at } : {}),
        ...(compact ? { hasAvatar: Boolean(person.has_avatar) } : {
          avatarBase64: person.avatar_data ? Buffer.from(person.avatar_data).toString('base64') : null,
          avatarMimeType: person.avatar_mime_type || null
        })
      })) });
    }

    const contactRoute = /^\/api\/v1\/participants\/([a-f0-9]{32})\/contacts$/.exec(path);
    if (req.method === 'GET' && contactRoute) {
      const { id } = getAuth(req);
      const peerId = contactRoute[1];
      const peer = db.prepare(`SELECT u.email,p.phone,p.email_visibility,p.phone_visibility,
        EXISTS(SELECT 1 FROM meetings m WHERE m.status='confirmed' AND
          ((m.requester_id=? AND m.recipient_id=u.id) OR (m.recipient_id=? AND m.requester_id=u.id))) AS confirmed
        FROM users u JOIN profiles p ON p.user_id=u.id
        WHERE u.id=? AND u.id<>? AND u.account_status='active' AND p.completed=1`).get(id, id, peerId, id);
      if (!peer) fail(404, 'PARTICIPANT_NOT_FOUND', 'Участник недоступен.');
      const visible = rule => rule === 'everyone' || (rule === 'meeting' && peer.confirmed);
      return send(res, 200, {
        ...(visible(peer.email_visibility) ? { email: peer.email } : {}),
        ...(peer.phone && visible(peer.phone_visibility) ? { phone: peer.phone } : {}),
      });
    }

    const avatarRoute = /^\/api\/v1\/participants\/([a-f0-9]{32})\/avatar$/.exec(path);
    if (req.method === 'GET' && avatarRoute) {
      const auth = getAuth(req);
      const row = db.prepare(`SELECT p.avatar_data FROM users u JOIN profiles p ON p.user_id=u.id
        WHERE u.id=? AND u.id<>? AND u.account_status='active' AND p.completed=1`).get(avatarRoute[1], auth.id);
      if (!row?.avatar_data) fail(404, 'AVATAR_NOT_FOUND', 'Фото недоступно.');
      res.writeHead(200, { 'Content-Type': 'image/jpeg', 'Cache-Control': 'no-store' });
      return res.end(row.avatar_data);
    }

    if (req.method === 'GET' && path === '/api/v1/chats/messages') {
      const { id } = getAuth(req);
      const after = url.searchParams.get('after') ?? '0';
      const cursor = Number(after);
      if (!/^\d+$/.test(after) || !Number.isSafeInteger(cursor)) {
        fail(400, 'INVALID_CHAT_CURSOR', 'Неверный курсор истории сообщений.');
      }
      const rows = chatPage.all(id, cursor, id, cursor, chatPageSize + 1);
      return send(res, 200, { messages: rows.slice(0, chatPageSize).map(chatMessage), hasMore: rows.length > chatPageSize });
    }

    if (req.method === 'GET' && path === '/api/v1/chats/changes') {
      const { id } = getAuth(req);
      const after = url.searchParams.get('after') ?? '0';
      const cursor = Number(after);
      if (!/^\d+$/.test(after) || !Number.isSafeInteger(cursor)) {
        fail(400, 'INVALID_CHAT_CURSOR', 'Неверный курсор истории сообщений.');
      }
      const upper = db.prepare('SELECT COALESCE(MAX(revision), 0) AS revision FROM chat_changes').get().revision;
      const rows = changedChatMessages.all(id, id, cursor, upper, id, id, chatPageSize + 1);
      const hasMore = rows.length > chatPageSize;
      const messages = rows.slice(0, chatPageSize).map(chatMessage);
      return send(res, 200, { messages, hasMore, nextAfter: hasMore ? messages.at(-1).revision : Math.max(cursor, upper) });
    }

    const chatMessageRoute = /^\/api\/v1\/chats\/messages\/(\d+)$/.exec(path);
    if (chatMessageRoute && (req.method === 'PUT' || req.method === 'DELETE')) {
      const { id } = getAuth(req);
      const messageId = Number(chatMessageRoute[1]);
      const body = req.method === 'PUT' ? await readJson(req) : null;
      const message = writeChatChange(() => {
        const row = Number.isSafeInteger(messageId) && db.prepare(`
          SELECT m.*, p.full_name, p.organization, p.avatar_data IS NOT NULL AS has_avatar, media.mime_type, c.revision
          FROM chat_messages m JOIN chat_changes c ON c.message_id=m.id
          LEFT JOIN active_profiles p ON p.user_id=m.recipient_id
          LEFT JOIN chat_media media ON media.message_id=m.id
          WHERE m.id=? AND m.sender_id=?`).get(messageId, id);
        if (!row) fail(404, 'CHAT_MESSAGE_NOT_FOUND', 'Сообщение недоступно.');
        row.peer_id = row.recipient_id;

        if (req.method === 'PUT') {
          if (row.deleted_at) fail(404, 'CHAT_MESSAGE_NOT_FOUND', 'Сообщение удалено.');
          const text = typeof body?.text === 'string' ? body.text.trim() : null;
          if (text === null || text.length > 4000 || (!text && !row.mime_type) || !Number.isSafeInteger(body?.revision)) {
            fail(400, 'INVALID_CHAT_MESSAGE', 'Проверьте текст сообщения.');
          }
          if (text === row.body) return chatMessage(row);
          if (body.revision !== row.revision) fail(409, 'CHAT_MESSAGE_CHANGED', 'Сообщение уже изменилось. Откройте его заново.');
          const editedAt = nowIso();
          db.prepare(`UPDATE chat_messages SET body=?, edited_at=?, original_body_hash=COALESCE(original_body_hash, ?)
            WHERE id=?`).run(text, editedAt, digest(row.body), messageId);
          recordChatChange.run(messageId);
          return chatMessage({ ...row, body: text, edited_at: editedAt, revision: chatRevision.get(messageId).revision });
        }

        if (row.deleted_at) return chatMessage(row);
        const deletedAt = nowIso();
        db.prepare("UPDATE chat_messages SET body='', deleted_at=?, original_body_hash=NULL WHERE id=?").run(deletedAt, messageId);
        db.prepare('DELETE FROM chat_media WHERE message_id=?').run(messageId);
        recordChatChange.run(messageId);
        return chatMessage({ ...row, body: '', mime_type: null, deleted_at: deletedAt, revision: chatRevision.get(messageId).revision });
      });
      return send(res, 200, { message });
    }

    const chatMediaRoute = /^\/api\/v1\/chats\/media\/(\d+)$/.exec(path);
    if (req.method === 'GET' && chatMediaRoute) {
      const { id } = getAuth(req);
      const messageId = Number(chatMediaRoute[1]);
      const media = Number.isSafeInteger(messageId) && db.prepare(`
        SELECT media.mime_type, media.content FROM chat_media media
        JOIN chat_messages message ON message.id=media.message_id
        WHERE message.id=? AND (message.sender_id=? OR message.recipient_id=?)`
      ).get(messageId, id, id);
      if (!media) fail(404, 'CHAT_MEDIA_NOT_FOUND', 'Вложение недоступно.');
      res.writeHead(200, {
        'Content-Type': media.mime_type, 'Content-Length': media.content.length,
        'Cache-Control': 'private, no-store', 'X-Content-Type-Options': 'nosniff',
      });
      return res.end(media.content);
    }

    const chatRoute = /^\/api\/v1\/chats\/([a-f0-9]{32})\/messages(\/media)?$/.exec(path);
    if (req.method === 'POST' && chatRoute) {
      const { id } = getAuth(req);
      const peerId = chatRoute[1];
      const isMedia = Boolean(chatRoute[2]);
      const mimeType = isMedia ? req.headers['content-type']?.toLowerCase() : null;
      if (isMedia && !chatMediaTypes.has(mimeType)) {
        fail(415, 'CHAT_MEDIA_TYPE_UNSUPPORTED', 'Этот формат вложения не поддерживается.');
      }
      const body = isMedia ? null : await readJson(req);
      const text = typeof body?.text === 'string' ? body.text.trim() : '';
      const clientId = isMedia ? url.searchParams.get('clientId') : body?.clientId;
      if (typeof clientId !== 'string' || !/^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/.test(clientId) ||
          (!isMedia && (!text || text.length > 4000))) {
        fail(400, 'INVALID_CHAT_MESSAGE', 'Проверьте идентификатор отправки и длину сообщения.');
      }
      const findPeer = db.prepare(`SELECT p.full_name, p.organization, p.avatar_data IS NOT NULL AS has_avatar
        FROM profiles p JOIN users u ON u.id=p.user_id WHERE p.user_id=? AND p.completed=1 AND u.account_status='active'`);
      let peer = findPeer.get(peerId);
      if (isMedia && (id === peerId || !peer)) fail(404, 'CHAT_PEER_NOT_FOUND', 'Участник недоступен для переписки.');
      const content = isMedia ? await readBody(req, mediaLimit) : null;
      if (content?.length === 0) fail(400, 'CHAT_MEDIA_EMPTY', 'Файл пуст.');
      const contentHash = content ? digest(content) : null;
      const previousMessage = db.prepare(`SELECT message.*, media.mime_type, media.content_hash
        FROM chat_messages message LEFT JOIN chat_media media ON media.message_id=message.id
        WHERE message.sender_id=? AND message.client_id=?`);
      if (content && !previousMessage.get(id, clientId)) await validateMedia(content, mimeType, fail);
      getAuth(req);
      peer = findPeer.get(peerId);
      const existing = previousMessage.get(id, clientId);
      if (existing?.deleted_at) fail(410, 'CHAT_MESSAGE_DELETED', 'Это сообщение было удалено.');
      if (existing && (existing.recipient_id !== peerId || (existing.original_body_hash ?? digest(existing.body)) !== digest(text) ||
          existing.mime_type !== mimeType || existing.content_hash !== contentHash)) {
        fail(409, 'CHAT_MESSAGE_CONFLICT', 'Идентификатор уже использован для другого сообщения.');
      }
      if (id === peerId || !peer) fail(404, 'CHAT_PEER_NOT_FOUND', 'Участник недоступен для переписки.');
      const sentAt = existing?.sent_at ?? nowIso();
      let messageId = existing?.id;
      if (!existing) {
        messageId = writeChatChange(() => {
          if (content) checkQuota(db, id, content.length, fail);
          const newId = Number(db.prepare(
            'INSERT INTO chat_messages(sender_id, recipient_id, client_id, body, sent_at) VALUES(?,?,?,?,?)'
          ).run(id, peerId, clientId, text, sentAt).lastInsertRowid);
          if (content) db.prepare('INSERT INTO chat_media VALUES(?,?,?,?)').run(newId, mimeType, contentHash, content);
          recordChatChange.run(newId);
          return newId;
        });
      }
      return send(res, existing ? 200 : 201, { message: chatMessage({
        ...peer, id: messageId, sender_id: id, peer_id: peerId, body: existing?.body ?? text, sent_at: sentAt, mime_type: mimeType,
        edited_at: existing?.edited_at, revision: chatRevision.get(messageId).revision,
      }) });
    }

    if (req.method === 'GET' && path === '/api/v1/meetings/availability') {
      const { id } = getAuth(req);
      return send(res, 200, meetings.availability(id, url.searchParams.get('peerId') ?? ''));
    }

    if (path === '/api/v1/meetings') {
      if (req.method === 'GET') return send(res, 200, { meetings: meetings.list(getAuth(req).id) });
      if (req.method === 'POST') {
        const body = await readJson(req, 2048);
        const result = meetings.create(getAuth(req).id, body);
        if (result.created) catalogChanged();
        return send(res, result.created ? 201 : 200, { meeting: result.meeting });
      }
    }

    const meetingAction = /^\/api\/v1\/meetings\/(\d+)\/(accept|decline|cancel)$/.exec(path);
    if (req.method === 'POST' && meetingAction) {
      const { id } = getAuth(req);
      const meetingId = Number(meetingAction[1]);
      if (!Number.isSafeInteger(meetingId)) fail(404, 'MEETING_NOT_FOUND', 'Встреча не найдена.');
      const meeting = meetings.change(id, meetingId, meetingAction[2]);
      catalogChanged();
      return send(res, 200, { meeting });
    }

    if (req.method === 'GET' && ['/api/v1/news', '/api/v1/program'].includes(path)) {
      getAuth(req);
      const kind = path === '/api/v1/news' ? 'posts' : 'sessions';
      const content = await publishedContent(kind, url.searchParams.get('refresh') === '1');
      if (kind === 'posts') return send(res, 200, content);
      // The panel cache is shared. Only attach bookmarks to this participant's response.
      const { id } = getAuth(req);
      return send(res, 200, { ...content, favoriteSessionIds: favoriteIds(id) });
    }

    if (path === '/api/v1/users/me/favorites' && ['PUT', 'DELETE'].includes(req.method)) {
      const { id } = getAuth(req);
      const sessionId = url.searchParams.get('sessionId')?.trim();
      if (!sessionId) fail(400, 'INVALID_SESSION_ID', 'Укажите сессию программы.');
      if (req.method === 'PUT') {
        const { sessions } = await publishedContent('sessions');
        if (!sessions.some(session => session.id === sessionId)) {
          fail(404, 'SESSION_NOT_FOUND', 'Сессия недоступна. Обновите программу.');
        }
        getAuth(req);
        db.prepare('INSERT INTO program_favorites(user_id, session_id) VALUES(?,?) ON CONFLICT DO NOTHING')
          .run(id, sessionId);
      } else {
        db.prepare('DELETE FROM program_favorites WHERE user_id=? AND session_id=?').run(id, sessionId);
      }
      return send(res, 200, { favoriteSessionIds: favoriteIds(id) });
    }

    if (req.method === 'POST' && path === '/api/v1/venue/route') {
      getAuth(req);
      const body = await readJson(req, 2048);
      const result = await makeVenueRoute(venueRouting, body);
      return send(res, 200, result);
    }

    if (req.method === 'PUT' && path === '/api/v1/users/me/contact-visibility') {
      const body = await readJson(req, 1024);
      const { id } = getAuth(req);
      const options = ['everyone', 'meeting', 'nobody'];
      if (!options.includes(body?.emailVisibility) || !options.includes(body?.phoneVisibility)) {
        fail(400, 'INVALID_VISIBILITY', 'Выберите видимость для почты и телефона.');
      }
      db.prepare('UPDATE profiles SET email_visibility=?,phone_visibility=?,updated_at=? WHERE user_id=?')
        .run(body.emailVisibility, body.phoneVisibility, nowIso(), id);
      return send(res, 200, { emailVisibility: body.emailVisibility, phoneVisibility: body.phoneVisibility });
    }
    if (path.startsWith('/api/v1/users/me')) {
      const auth = getAuth(req, { requireProfile: false });
      if (req.method === 'GET' && path === '/api/v1/users/me') return send(res, 200, { user: bundle(db.prepare('SELECT * FROM users WHERE id=?').get(auth.id)) });
      if (req.method === 'PUT' && path === '/api/v1/users/me/profile') {
        const profile = readProfile(await readJson(req, 768 * 1024)); const now = nowIso();
        if (profile.avatarData) await validateAvatar(profile.avatarData, fail);
        getAuth(req, { requireProfile: false });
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
        recommendations.refresh();
        catalogChanged();
        return send(res, 200, { user: bundle(db.prepare('SELECT * FROM users WHERE id=?').get(auth.id)) });
      }
      if (req.method === 'POST' && path === '/api/v1/users/me/delete') {
        const { password } = await readJson(req, 2048) ?? {};
        if (typeof password !== 'string' || !password || password.length > 128)
          fail(403, 'REAUTH_REQUIRED', 'Введите текущий пароль для удаления аккаунта.');
        getAuth(req, { requireProfile: false });
        limits.password(req, auth.email, () => {
          const user = db.prepare("SELECT password_salt,password_hash FROM users WHERE id=? AND account_status='active'").get(auth.id);
          return user && passwordMatches(password, user.password_salt, user.password_hash);
        });
        const replacementEmail = `deleted+${auth.id}@invalid.local`;
        const now = nowIso();
        db.exec('BEGIN IMMEDIATE');
        try {
          logDeletion(storage, auth.id);
          meetings.cancelUpcomingForUser(auth.id, now);
          db.prepare('DELETE FROM program_favorites WHERE user_id=?').run(auth.id);
          db.prepare('DELETE FROM email_challenges WHERE email=?').run(auth.email);
          db.prepare('DELETE FROM pending_registrations WHERE email=?').run(auth.email);
          db.prepare("UPDATE users SET email=?,password_hash='',password_salt='',account_status='deleted',updated_at=? WHERE id=?").run(replacementEmail, now, auth.id);
          db.prepare('DELETE FROM profiles WHERE user_id=?').run(auth.id);
          db.prepare('DELETE FROM sessions WHERE user_id=?').run(auth.id);
          db.exec('COMMIT');
        } catch (error) {
          db.exec('ROLLBACK');
          throw error;
        }
        recommendations.refresh();
        catalogChanged();
        return send(res, 200, { message: 'Учётная запись и профиль удалены.' });
      }
    }
    if (req.method === 'POST' && path === '/api/v1/auth/logout-all') {
      const auth = getAuth(req, { requireProfile: false });
      db.prepare('DELETE FROM sessions WHERE user_id=?').run(auth.id);
      return send(res, 200, { message: 'Все сеансы завершены.' });
    }
    if (req.method === 'POST' && path === '/api/v1/auth/logout') {
      const auth = getAuth(req, { requireProfile: false });
      db.prepare('DELETE FROM sessions WHERE token_hash=?').run(digest(auth.token));
      return send(res, 200, { message: 'Сеанс завершён.' });
    }
    fail(404, 'NOT_FOUND', 'Метод не найден.');
  } catch (error) {
    return sendError(res, error);
  }
});

const host = process.env.HOST || '127.0.0.1';
const port = Number(process.env.PORT || 8080);
server.listen(port, host, () => {
  const boundPort = server.address().port;
  console.log(`Sirius API listening on ${host}:${boundPort}; open http://localhost:${boundPort}/health in a browser; Android emulator API: http://10.0.2.2:${boundPort}/api/v1/; SQLite: ${dbPath}`);
});
if (localOperators.size) startLocalContentServer();
if (storage) dailyBackups(db, storage);
function shutdown() {
  server.close();
  limits.close();
  recommendations.close();
  db.close();
  process.exit(0);
}
process.on('SIGINT', shutdown);
process.on('SIGTERM', shutdown);
