import { backup, DatabaseSync } from 'node:sqlite';
import { createCipheriv, createDecipheriv, randomBytes } from 'node:crypto';
import { appendFileSync, constants, copyFileSync, createReadStream, createWriteStream, existsSync, linkSync,
  lstatSync, mkdtempSync, openSync, closeSync, readSync, readFileSync,
  realpathSync, rmSync, statSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { pipeline } from 'node:stream/promises';
import { pathToFileURL } from 'node:url';

// Production profile: Linux, filesystem mounted directly on a LUKS mapper.
// Fail before opening SQLite if its containing device cannot be verified.
export function requireEncrypted(path) {
  if (process.platform !== 'linux') throw Error('Production requires a verified Linux LUKS volume');
  const dev = statSync(path, { bigint: true }).dev;
  const major = (dev >> 8n) & 4095n;
  const minor = (dev & 255n) | ((dev >> 12n) & 0xffffff00n);
  const uuid = readFileSync('/sys/dev/block/' + major + ':' + minor + '/dm/uuid', 'utf8');
  if (!/^CRYPT-LUKS[12]-/.test(uuid)) throw Error('Expected a LUKS mapper');
}

export function productionStorage(path) {
  if (process.env.NODE_ENV !== 'production') return null;
  process.umask(0o077);
  const { SIRIUS_DELETION_LOG: ledger, SIRIUS_BACKUP_KEY_FILE: secret, SIRIUS_BACKUP_DIR: directory } = process.env;
  if (!ledger || !secret || !directory) throw Error('Set deletion log, backup key file and backup directory');
  requireEncrypted(dirname(path));
  for (const name of [path, path + '-wal', path + '-shm', path + '-journal']) {
    if (existsSync(name) && (!lstatSync(name).isFile() || statSync(name).dev !== statSync(dirname(path)).dev))
      throw Error('Unexpected database path');
  }
  requireEncrypted(ledger);
  if (!statSync(ledger).isFile() || !statSync(directory).isDirectory() ||
      realpathSync(secret).startsWith(realpathSync(directory) + '/') || (statSync(secret).mode & 0o077))
    throw Error('Provide a private key file outside the backup directory and a durable deletion log');
  const hex = readFileSync(secret, 'utf8').trim();
  if (!/^[a-fA-F0-9]{64}$/.test(hex)) throw Error('Expected a 32-byte hex backup key');
  return { ledger, key: Buffer.from(hex, 'hex'), directory, path };
}

export function logDeletion(config, id) {
  if (config) appendFileSync(config.ledger, id + '\n', { flag: 'a', flush: true, mode: 0o600 });
}

export function applyDeletions(db, ledger) {
  const ids = readFileSync(ledger, 'utf8').split(/\r?\n/).filter(Boolean);
  if (ids.some(id => !/^[a-f0-9]{32}$/.test(id))) throw Error('Invalid deletion log');
  db.exec('BEGIN IMMEDIATE');
  try {
    for (const id of new Set(ids)) {
      const user = db.prepare("SELECT email FROM users WHERE id=? AND account_status!='deleted'").get(id);
      if (!user) continue;
      db.prepare("UPDATE meetings SET status='cancelled' WHERE (requester_id=? OR recipient_id=?) AND status IN ('pending','confirmed') AND starts_at>?").run(id, id, new Date().toISOString());
      db.prepare('DELETE FROM sessions WHERE user_id=?').run(id);
      db.prepare('DELETE FROM email_challenges WHERE email=?').run(user.email);
      db.prepare('DELETE FROM pending_registrations WHERE email=?').run(user.email);
      db.prepare('DELETE FROM program_favorites WHERE user_id=?').run(id);
      db.prepare('DELETE FROM profiles WHERE user_id=?').run(id);
      db.prepare("UPDATE users SET email=?,password_hash='',password_salt='',account_status='deleted',updated_at=? WHERE id=?")
        .run('deleted+' + id + '@invalid.local', new Date().toISOString(), id);
    }
    db.exec('COMMIT');
  } catch (error) {
    db.exec('ROLLBACK');
    throw error;
  }
}

function publish(source, target) {
  // Windows test environments can disallow hard links. Never overwrite a live file.
  if (process.platform === 'win32') copyFileSync(source, target, constants.COPYFILE_EXCL);
  else linkSync(source, target);
}

// The clear snapshot exists only beside SQLite, on the protected filesystem.
export async function snapshot(db, { path, directory, key }) {
  const temp = mkdtempSync(join(dirname(path), '.snapshot-'));
  const plain = join(temp, 'db');
  const work = mkdtempSync(join(directory, '.encrypt-'));
  const file = join(work, 'archive');
  const target = join(directory, 'sirius-' + Date.now() + '.gcm');
  try {
    await backup(db, plain);
    const iv = randomBytes(12);
    const cipher = createCipheriv('aes-256-gcm', key, iv);
    appendFileSync(file, iv, { mode: 0o600, flag: 'wx' });
    await pipeline(createReadStream(plain), cipher, createWriteStream(file, { flags: 'a' }));
    appendFileSync(file, cipher.getAuthTag(), { flush: true });
    publish(file, target);
    return target;
  } finally {
    rmSync(temp, { recursive: true, force: true });
    rmSync(work, { recursive: true, force: true });
  }
}

export async function restore(archive, { path, ledger, key }) {
  if (['', '-wal', '-shm', '-journal'].some(s => existsSync(path + s))) throw Error('Restore only to a new path');
  const temp = mkdtempSync(join(dirname(path), '.restore-'));
  const plain = join(temp, 'db');
  try {
    const size = statSync(archive).size;
    if (size <= 28) throw Error('Truncated backup');
    const iv = Buffer.alloc(12), tag = Buffer.alloc(16);
    const fd = openSync(archive, 'r');
    try {
      if (readSync(fd, iv, 0, 12, 0) !== 12 || readSync(fd, tag, 0, 16, size - 16) !== 16)
        throw Error('Truncated backup');
    } finally { closeSync(fd); }
    const cipher = createDecipheriv('aes-256-gcm', key, iv);
    cipher.setAuthTag(tag);
    await pipeline(createReadStream(archive, { start: 12, end: size - 17 }), cipher,
      createWriteStream(plain, { flags: 'wx', mode: 0o600 }));
    const db = new DatabaseSync(plain);
    try {
      db.exec('PRAGMA temp_store=MEMORY; PRAGMA journal_mode=DELETE; PRAGMA secure_delete=ON;');
      applyDeletions(db, ledger);
      db.exec('DELETE FROM sessions; DELETE FROM email_challenges; DELETE FROM pending_registrations;');
      if (db.prepare('PRAGMA integrity_check').get().integrity_check !== 'ok' ||
          db.prepare('PRAGMA foreign_key_check').get()) throw Error('Inconsistent backup');
    } finally { db.close(); }
    publish(plain, path);
  } finally { rmSync(temp, { recursive: true, force: true }); }
}

export function dailyBackups(db, config) {
  async function run() {
    try {
      await snapshot(db, config);
      console.log('Encrypted backup complete');
      setTimeout(run, 86400000).unref();
    } catch {
      console.error('Encrypted backup failed. Check storage and permissions.');
      setTimeout(run, 300000).unref();
    }
  }
  void run();
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  if (process.argv[2] !== 'restore' || !process.argv[3] || !process.env.SIRIUS_DB_PATH || process.env.NODE_ENV !== 'production')
    throw Error('Set production storage variables and run node storage.mjs restore <archive>');
  await restore(process.argv[3], productionStorage(resolve(process.env.SIRIUS_DB_PATH)));
}
