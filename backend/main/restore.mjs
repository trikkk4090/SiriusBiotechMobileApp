// One-time import of a consistent, stopped Windows installation. Never overwrite a live database.
import { copyFileSync, constants, existsSync, writeFileSync } from 'node:fs';
import { DatabaseSync } from 'node:sqlite';

const source = '/tmp/main-backup.sqlite';
const target = '/app/data/main.sqlite';
if ([target, target + '-wal', target + '-shm'].some(path => existsSync(path))) {
  throw new Error('Refusing to overwrite an existing database.');
}
const db = new DatabaseSync(source, { readOnly: true });
if (db.prepare('PRAGMA integrity_check').get().integrity_check !== 'ok' ||
    db.prepare('PRAGMA foreign_key_check').get()) throw new Error('Inconsistent SQLite backup');
for (const table of ['users', 'profiles', 'sessions', 'chat_messages', 'meetings']) {
  console.log(table, db.prepare('SELECT COUNT(*) AS n FROM ' + table).get().n);
}
db.close();
writeFileSync('/app/data/windows-private', 'Private database\n', { mode: 0o600 });
writeFileSync('/app/data/smtp-only', 'SMTP required\n', { mode: 0o600 });
copyFileSync(source, target, constants.COPYFILE_EXCL);
