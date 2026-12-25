const minute = 60000;

export function createLimits(db, fail, digest) {
  db.exec(`CREATE TABLE IF NOT EXISTS rate_events (
    id INTEGER PRIMARY KEY, kind TEXT NOT NULL, subject TEXT NOT NULL, at INTEGER NOT NULL
  );
  CREATE INDEX IF NOT EXISTS rate_subject ON rate_events(kind,subject,at);
  CREATE INDEX IF NOT EXISTS rate_time ON rate_events(at);
  CREATE TABLE IF NOT EXISTS password_locks(subject TEXT PRIMARY KEY, until INTEGER NOT NULL);`);
  const count = db.prepare('SELECT count(*) AS n FROM rate_events WHERE kind=? AND subject=? AND at>?');
  const add = db.prepare('INSERT INTO rate_events(kind,subject,at) VALUES(?,?,?)');
  const clear = db.prepare("DELETE FROM rate_events WHERE kind='password' AND subject=?");
  const lock = db.prepare('INSERT OR REPLACE INTO password_locks VALUES(?,?)');
  const locked = db.prepare('SELECT 1 FROM password_locks WHERE subject=? AND until>?');
  const cleanEvents = db.prepare("DELETE FROM rate_events WHERE at<=? OR (kind='password' AND at<=?)");
  const cleanLocks = db.prepare('DELETE FROM password_locks WHERE until<=?');
  function clean(now) {
    cleanEvents.run(now - 60 * minute, now - 15 * minute);
    cleanLocks.run(now);
  }
  clean(Date.now());
  const timer = setInterval(() => clean(Date.now()), 15 * minute).unref();

  function transaction(work) {
    db.exec('BEGIN IMMEDIATE');
    try {
      const result = work(Date.now());
      db.exec('COMMIT');
      return result;
    } catch (error) {
      db.exec('ROLLBACK');
      throw error;
    }
  }
  function network(req, kind, now) {
    const key = digest(req.socket.remoteAddress || 'unknown');
    if (count.get(kind, key, now - minute).n >= 120)
      fail(429, 'NETWORK_RATE_LIMITED', 'Слишком много запросов. Попробуйте позже.');
    add.run(kind, key, now);
  }
  return {
    close() { clearInterval(timer); },
    password(req, email, verify, failureStatus = 403) {
      const subject = digest(email);
      const ok = transaction(now => {
        network(req, 'login-ip', now);
        if (locked.get(subject, now))
          fail(429, 'LOGIN_RATE_LIMITED', 'Слишком много попыток входа. Попробуйте позже.');
        if (verify()) {
          clear.run(subject);
          return true;
        }
        add.run('password', subject, now);
        if (count.get('password', subject, now - 15 * minute).n >= 5) {
          lock.run(subject, now + 15 * minute);
          clear.run(subject);
        }
        return false;
      });
      if (!ok) fail(failureStatus, 'INVALID_CREDENTIALS', 'Проверьте почту и пароль.');
    },
    mail(req, email, purpose) {
      const key = digest(email);
      transaction(now => {
        network(req, 'mail-ip', now);
        if (count.get('mail', key, now - 60 * minute).n >= 5)
          fail(429, 'MAIL_RATE_LIMITED', 'Слишком много запросов. Попробуйте позже.');
        if (count.get('mail-' + purpose, key, now - minute).n)
          fail(429, 'RESEND_TOO_SOON', 'Повторная отправка кода будет доступна через минуту.');
        add.run('mail', key, now);
        add.run('mail-' + purpose, key, now);
      });
    },
  };
}
