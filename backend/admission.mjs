import { readFileSync, statSync } from 'node:fs';

// An absent configuration denies access. Never interpret a read failure as an empty roster.
export function createAdmission(db, meetings, fail, changed) {
  const file = process.env.ALLOWED_EMAILS_FILE;
  const demo = process.env.SIRIUS_DEMO === 'true';
  const isolatedTest = process.env.NODE_ENV === 'test' && process.env.HOST === '127.0.0.1';
  const synthetic = (demo || isolatedTest) && process.env.ALLOW_ANY_EMAIL === 'true';
  if (!file && !synthetic && process.env.NODE_ENV === 'production') throw Error('Set ALLOWED_EMAILS_FILE');
  let stamp, addresses;
  const users = db.prepare("SELECT id,email,account_status FROM users WHERE account_status IN ('active','revoked')");
  const setStatus = db.prepare('UPDATE users SET account_status=?,updated_at=? WHERE id=?');
  const invalidate = db.prepare('DELETE FROM sessions WHERE user_id=?');
  const clearCodes = db.prepare('DELETE FROM email_challenges WHERE email=?');
  const clearRegistration = db.prepare('DELETE FROM pending_registrations WHERE email=?');
  const invalidateChats = db.prepare('INSERT OR REPLACE INTO chat_changes(message_id) SELECT id FROM chat_messages WHERE sender_id=? OR recipient_id=?');
  function sync() {
    if (!file) return;
    let next, version;
    try {
      const stat = statSync(file, { bigint: true });
      version = [stat.ino, stat.size, stat.mtimeNs, stat.ctimeNs].join(':');
      if (version === stamp) return;
      const lines = readFileSync(file, 'utf8').split(/\r?\n/).map(line => line.trim().toLowerCase());
      next = new Set(lines.filter(line => line && !line.startsWith('#')));
      if ([...next].some(email => !/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email))) throw Error('Invalid roster');
    } catch {
      fail(503, 'ALLOWLIST_UNAVAILABLE', 'Список разрешённых адресов временно недоступен.');
    }
    let dirty = false;
    db.exec('BEGIN IMMEDIATE');
    try {
      const now = new Date().toISOString();
      for (const { id, email, account_status } of users.all()) {
        const status = next.has(email) ? 'active' : 'revoked';
        if (status === account_status) continue;
        dirty = true;
        setStatus.run(status, now, id);
        invalidateChats.run(id, id);
        if (status === 'revoked') {
          invalidate.run(id);
          meetings.cancelUpcomingForUser(id, now);
        }
      }
      for (const { email } of db.prepare('SELECT email FROM email_challenges UNION SELECT email FROM pending_registrations').all()) {
        if (!next.has(email)) {
          clearCodes.run(email);
          clearRegistration.run(email);
        }
      }
      db.exec('COMMIT');
    } catch (error) {
      db.exec('ROLLBACK');
      throw error;
    }
    addresses = next;
    stamp = version;
    if (dirty) changed();
  }
  sync();
  if (file) setInterval(() => {
    try { sync(); } catch { stamp = undefined; } // Requests fail closed until a valid file is available.
  }, 1000).unref();
  return email => {
    sync();
    return file ? addresses.has(email) : synthetic && email.endsWith('@example.test');
  };
}
