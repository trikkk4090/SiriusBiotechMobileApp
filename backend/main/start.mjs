import { randomBytes } from 'node:crypto';
import { existsSync, readFileSync, writeFileSync } from 'node:fs';
import { parseEnv } from 'node:util';

const env = process.env;
const privateInstall = env.SIRIUS_PRIVATE === 'true';
const settings = privateInstall ? '/run/secrets/server_env' : '/config/server.env';
const config = privateInstall || existsSync(settings) ? parseEnv(readFileSync(settings, 'utf8')) : {};
for (const key of ['SMTP_HOST', 'SMTP_PORT', 'SMTP_SECURITY', 'SMTP_USERNAME', 'SMTP_PASSWORD', 'SMTP_FROM',
  'CHALLENGE_PEPPER', 'SIRIUS_LOCAL_CONTENT_TOKEN', 'SIRIUS_MEETING_DATES', 'SIRIUS_MEETING_TABLES',
  'SIRIUS_CONTENT_BASE_URL', 'SIRIUS_CONTENT_ADMIN_CODE', 'SIRIUS_CONTENT_CACHE_TTL_MS',
  'ALLOWED_EMAILS_FILE', 'SIRIUS_YANDEX_ROUTER_KEY', 'SIRIUS_VENUE_CALIBRATION_FILE']) {
  if (privateInstall && key === 'SIRIUS_CONTENT_BASE_URL') continue;
  if (config[key]) env[key] = config[key];
}
if (privateInstall) {
  if (!existsSync('/app/data/windows-private') || !existsSync('/app/data/main.sqlite')) {
    throw new Error('Expected an imported database. Restore the SQLite snapshot first.');
  }
  if (!env.SIRIUS_CONTENT_BASE_URL?.startsWith('https://')) throw new Error('Configure the organizer HTTPS URL');
  env.SIRIUS_CONTENT_ADMIN_CODE = readFileSync('/run/secrets/panel_code', 'utf8').trim();
  if (!env.SIRIUS_CONTENT_ADMIN_CODE || !env.CHALLENGE_PEPPER || !env.SMTP_HOST) {
    throw new Error('Private configuration is incomplete');
  }
}

function persistentKey(name) {
  const path = '/app/data/' + name;
  if (!existsSync(path)) writeFileSync(path, randomBytes(32).toString('hex'), { flag: 'wx', mode: 0o600 });
  return readFileSync(path, 'utf8').trim();
}

// Enabling a local inbox on a database with real accounts would expose reset codes.
const locked = '/app/data/smtp-only';
if (env.SMTP_HOST) {
  if (!env.SMTP_FROM || (env.SMTP_USERNAME && !env.SMTP_PASSWORD)) throw new Error('Incomplete SMTP settings');
  if (!existsSync(locked)) writeFileSync(locked, 'SMTP required\n', { flag: 'wx' });
} else {
  if (existsSync(locked) || env.SMTP_USERNAME || env.SMTP_PASSWORD || env.SMTP_FROM) {
    throw new Error('Configure SMTP before starting this database');
  }
  env.SIRIUS_LOCAL_INBOX = 'true';
}
if (!privateInstall && existsSync('/app/data/windows-private')) {
  throw new Error('This database requires the Windows launcher and its saved credentials');
}
env.CHALLENGE_PEPPER ||= persistentKey('pepper');
if (!env.SIRIUS_CONTENT_ADMIN_CODE) {
  env.SIRIUS_LOCAL_CONTENT_TOKEN ||= persistentKey('admin-key');
  env.SIRIUS_WEB_ADMIN = 'true';
} else {
  delete env.SIRIUS_LOCAL_CONTENT_TOKEN;
}
await import('../server.mjs');
