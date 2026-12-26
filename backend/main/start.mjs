import { randomBytes } from 'node:crypto';
import { existsSync, readFileSync, writeFileSync } from 'node:fs';
import { parseEnv } from 'node:util';

const env = process.env;
if (env.SIRIUS_PRIVATE === 'true') throw Error('Private installations require their original launcher');
const synthetic = env.SIRIUS_SYNTHETIC === 'true';
const mailDisabled = env.SIRIUS_MAIL_DISABLED === 'true';
const settings = '/config/server.env';
const config = !synthetic && existsSync(settings) ? parseEnv(readFileSync(settings, 'utf8')) : {};
for (const key of ['SMTP_HOST', 'SMTP_PORT', 'SMTP_SECURITY', 'SMTP_USERNAME', 'SMTP_PASSWORD', 'SMTP_FROM',
  'CHALLENGE_PEPPER', 'SIRIUS_TRUSTED_PROXIES',
  'SIRIUS_CONTENT_BASE_URL', 'SIRIUS_CONTENT_ADMIN_CODE', 'SIRIUS_CONTENT_CACHE_TTL_MS',
  'SIRIUS_MEDIA_USER_BYTES', 'SIRIUS_MEDIA_FORUM_BYTES', 'SIRIUS_YANDEX_ROUTER_KEY', 'SIRIUS_VENUE_CALIBRATION_FILE']) {
  if (config[key]) env[key] = config[key];
}
env.SIRIUS_PG_MARKER='/app/data/postgres-initialized';
if (mailDisabled && (synthetic || env.SMTP_HOST || env.SIRIUS_GMAIL_FILE ||
    env.SIRIUS_LOCAL_INBOX === 'true')) throw Error('Conflicting mail settings');
env.SIRIUS_EXPECT_POSTGRES=String(existsSync(env.SIRIUS_PG_MARKER));

function persistentKey(name) {
  const path = '/app/data/' + name;
  if (!existsSync(path)) writeFileSync(path, randomBytes(32).toString('hex'), { flag: 'wx', mode: 0o600 });
  return readFileSync(path, 'utf8').trim();
}

// Enabling a local inbox on a database with real accounts would expose reset codes.
const locked = '/app/data/smtp-only';
if (synthetic) {
  if (env.NODE_ENV !== 'development' || env.SMTP_HOST || env.SIRIUS_GMAIL_FILE || existsSync(locked) ||
      existsSync('/app/data/main.sqlite') || (env.SIRIUS_IMPORT_SQLITE && existsSync(env.SIRIUS_IMPORT_SQLITE))) {
    throw new Error('Synthetic stand must have its own empty volumes, without SMTP or SQLite import');
  }
  env.SIRIUS_LOCAL_INBOX = 'true';
} else {
  if ((!mailDisabled && !env.SMTP_HOST && !env.SIRIUS_GMAIL_FILE) || env.SIRIUS_LOCAL_INBOX === 'true') {
    throw new Error('SMTP or Gmail API required. For fictional @example.test accounts start the separate synthetic stand.');
  }
  if (env.SMTP_HOST && (!env.SMTP_FROM || (env.SMTP_USERNAME && !env.SMTP_PASSWORD))) throw new Error('Incomplete SMTP settings');
  if (!existsSync(locked)) writeFileSync(locked, 'External delivery required\n', { flag: 'wx' });
}
if (existsSync('/app/data/windows-private')) {
  throw new Error('This database requires the Windows launcher and its saved credentials');
}
env.CHALLENGE_PEPPER ||= persistentKey('pepper');
await import('../pg/api.mjs');
