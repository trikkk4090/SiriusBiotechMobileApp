import test from 'node:test';
import assert from 'node:assert/strict';
import { DatabaseSync } from 'node:sqlite';
import { randomBytes } from 'node:crypto';
import { mkdtempSync, rmSync, readFileSync, writeFileSync, existsSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { createLimits } from './limits.mjs';
import { snapshot, restore, logDeletion } from './storage.mjs';

function workspace(t) {
  const dir = mkdtempSync(join(tmpdir(), 'sirius-security-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  return dir;
}

test('account windows and shared mail budget survive restart, distinct network addresses and expiry', t => {
  const path = join(workspace(t), 'rate.sqlite');
  const fail = (_, code) => { throw Error(code); };
  const req = ip => ({socket: {remoteAddress: '127.0.0.' + ip}});
  const email = 'user@example.test';
  let now = Date.now();
  t.mock.method(Date, 'now', () => now);
  for (const phase of [1, 2]) {
    const db = new DatabaseSync(path);
    const limits = createLimits(db, fail, key => key);
    try {
      if (phase === 1) {
        assert.throws(() => limits.password(req(1), email, () => false), /INVALID_CREDENTIALS/);
        now += 16 * 60000;
        for (let i = 0; i < 5; i++) {
          assert.throws(() => limits.password(req(i), email, () => false), /INVALID_CREDENTIALS/);
          limits.mail(req(i), email, i % 2 ? 'verify' : 'reset');
          now += 61000;
        }
      } else {
        assert.throws(() => limits.password(req(9), email, () => true), /LOGIN_RATE_LIMITED/);
        assert.throws(() => limits.mail(req(9), email, 'verify'), /MAIL_RATE_LIMITED/);
        now += 15 * 60000;
        limits.password(req(9), email, () => true);
        now += 60 * 60000;
        limits.mail(req(9), email, 'verify');
      }
    } finally { limits.close(); db.close(); }
  }
});

test('encrypted online backup authenticates, skips deleted accounts and invalidates old credentials', async t => {
  const directory = workspace(t);
  const path = join(directory, 'live.sqlite');
  const ledger = join(directory, 'deletions');
  const key = randomBytes(32);
  const db = new DatabaseSync(path);
  const id = 'a'.repeat(32);
  let archive;
  try {
    db.exec(`PRAGMA journal_mode=WAL;
      CREATE TABLE users(id,email,password_hash,password_salt,account_status,updated_at);
      CREATE TABLE profiles(user_id);
      CREATE TABLE sessions(user_id);
      CREATE TABLE program_favorites(user_id);
      CREATE TABLE email_challenges(email);
      CREATE TABLE pending_registrations(email);
      CREATE TABLE meetings(requester_id,recipient_id,status,starts_at);`);
    db.prepare("INSERT INTO users VALUES(?,'private@example.test','hash','salt','active','')").run(id);
    db.prepare('INSERT INTO profiles VALUES(?)').run(id);
    db.prepare("INSERT INTO meetings VALUES(?,'bob','confirmed','2099-01-01')").run(id);
    db.exec("INSERT INTO sessions VALUES('bob')");
    archive = await snapshot(db, { path, directory, key });
  } finally { db.close(); }
  logDeletion({ledger}, id);
  const recovered = join(directory, 'restored.sqlite');
  const config = {path:recovered, ledger, key};
  const bytes = readFileSync(archive);
  assert.ok(!bytes.includes('private@example.test'));
  bytes[20] ^= 1;
  const damaged = join(directory,'damaged');
  writeFileSync(damaged,bytes);
  await assert.rejects(restore(damaged, config));
  assert.ok(!existsSync(recovered));
  await restore(archive, config);
  await assert.rejects(restore(archive, config), /new path/);
  const copy = new DatabaseSync(recovered);
  try {
    assert.equal(copy.prepare('SELECT account_status FROM users').get().account_status,'deleted');
    assert.equal(copy.prepare('SELECT status FROM meetings').get().status,'cancelled');
    for (const table of ['profiles','sessions']) assert.equal(copy.prepare('SELECT * FROM '+table).get(),undefined);
  } finally { copy.close(); }
});
