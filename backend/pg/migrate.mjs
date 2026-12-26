import { existsSync, readFileSync } from 'node:fs';
import { DatabaseSync } from 'node:sqlite';
import { isDeepStrictEqual } from 'node:util';
import { pathToFileURL } from 'node:url';
import { lock, one, pool, query, rows, transaction } from './database.mjs';
import { synthetic } from './policy.mjs';

const tables = ['users','profiles','sessions','email_challenges','pending_registrations','admin_audit_log',
  'local_content','program_favorites','chat_messages','chat_media','chat_changes','meetings','rate_events','password_locks'];
const sequences = { admin_audit_log:'id',chat_messages:'id',chat_changes:'revision',meetings:'id',rate_events:'id' };

async function importSnapshot(path) {
  const source = new DatabaseSync(path, {readOnly:true});
  const counts = {};
  try {
    source.exec('BEGIN');
    if (source.prepare('PRAGMA integrity_check').get().integrity_check !== 'ok' || source.prepare('PRAGMA foreign_key_check').get())
      throw Error('SQLite integrity check failed');
    for (const table of tables) {
      if (!(await one('SELECT NOT EXISTS(SELECT FROM '+table+') AS empty')).empty)
        throw Error('Refusing to merge into non-empty PostgreSQL: '+table);
      const columns = source.prepare('PRAGMA table_info('+table+')').all().map(c=>c.name);
      if (!columns.length) {
        if (['rate_events','password_locks','pending_registrations'].includes(table)) continue;
        throw Error('Missing SQLite table '+table);
      }
      const target = await rows('SELECT column_name FROM information_schema.columns WHERE table_schema=current_schema() AND table_name=$1',table);
      if (!columns.every(c=>/^[a-z_]+$/.test(c) && target.some(x=>x.column_name===c))) throw Error('Unsupported schema: '+table);
      const sql = 'INSERT INTO '+table+' ('+columns.join(',')+') VALUES ('+columns.map((_,i)=>'$'+(i+1)).join(',')+') RETURNING '+columns.join(',');
      counts[table] = 0;
      for (const row of source.prepare('SELECT * FROM '+table).iterate()) {
        const values = columns.map(c=>row[c] instanceof Uint8Array ? Buffer.from(row[c]) : row[c]);
        const saved = await one(sql,...values);
        if (!columns.every((c,i)=>isDeepStrictEqual(values[i],saved[c]) ||
              (typeof values[i]==='number' && String(values[i])===saved[c]))) throw Error('Value mismatch: '+table);
        counts[table]++;
      }
      if (Number((await one('SELECT count(*) AS n FROM '+table)).n)!==counts[table]) throw Error('Count mismatch: '+table);
      const serial = sequences[table];
      if (serial && counts[table]) await query("SELECT setval(pg_get_serial_sequence('"+table+"','"+serial+"'),max("+serial+")) FROM "+table);
    }
    await query("UPDATE users SET password_salt='',password_hash='' WHERE account_status='deleted'");
    await query("INSERT INTO admissions(email,enabled,blocked) SELECT email,account_status='active',account_status='blocked' FROM users WHERE account_status<>'deleted'");
    await query("DELETE FROM pending_registrations");
    await query("UPDATE meetings SET proposer=requester_id, actor='system'");
    await query("INSERT INTO chat_changes(message_id) SELECT id FROM chat_messages ON CONFLICT DO NOTHING");
    await query('ANALYZE users; ANALYZE profiles; ANALYZE admissions; ANALYZE sessions; ANALYZE meetings');
    return counts;
  } finally { source.close(); }
}

export async function migrate({source, dryRun=false,requireExisting=false}={}) {
  if (synthetic && source) throw Error('SQLite import is forbidden in synthetic mode');
  const rollback = Error('dry run');
  try {
    await transaction(async () => {
      await lock('schema');
      await query(readFileSync(new URL('schema.sql',import.meta.url),'utf8'));
      const previous = await one("SELECT details FROM migrations WHERE name='initial'");
      if (previous) {
        if (Boolean(previous.details.synthetic) !== synthetic) throw Error('Use separate databases for real and synthetic accounts');
        if (synthetic && (previous.details.imported || await one(`
          SELECT 1 FROM (
            SELECT email FROM admissions UNION ALL SELECT email FROM users WHERE account_status <> 'deleted'
            UNION ALL SELECT email FROM email_challenges UNION ALL SELECT email FROM pending_registrations
          ) addresses WHERE email !~* '^[^@[:space:]]+@example[.]test$' LIMIT 1`))) {
          throw Error('External addresses or imported accounts require SMTP');
        }
        if (source && !previous.details.imported) throw Error('Already initialized without import. Use a new database.');
        // Old deletion dates must never reactivate, including after a restore.
        // Keep the tombstone for a forum which has already been purged.
        await query(`UPDATE forum SET settings=(settings-'purgeAt') ||
          CASE WHEN coalesce(settings->>'purgeAt','')<>'' THEN
            jsonb_build_object('retention','Автоматическое удаление отключено. При закрытии доступа данные сохраняются.',
              'policyVersion',(settings->>'policyVersion')::int+1)
          ELSE '{}'::jsonb END
          WHERE id=1 AND settings ? 'purgeAt' AND NOT (settings ? 'purgedAt')`);
        console.log('PostgreSQL schema initialized');
        return;
      }
      if (requireExisting) throw Error('PostgreSQL volume missing. Restore PostgreSQL instead of re-importing an obsolete snapshot.');
      if (source && !existsSync(source)) throw Error('SQLite source missing');
      const counts = source ? await importSnapshot(source) : {};
      const settings = {
        dates: Array.from({length:5},(_,i)=>'2027-05-'+(17+i)), open:'09:00', close:'19:00',
        tables:Array.from({length:20},(_,i)=>String(i+1).padStart(2,'0')), closed:[], outgoing:null, incoming:null,
        contact:'Стойка регистрации саммита «Сириус.Биотех»', closeAt:'',
        retention:'Автоматическое удаление отключено. При закрытии доступа данные сохраняются.',
        policy:'Тестовый режим. Используйте вымышленные данные. Профиль виден допущенным участникам. Контакты открываются по вашим настройкам. Данные используются для поиска, общения и организации встреч. Удалить аккаунт можно в профиле.',
        policyVersion:1, draft:!synthetic,
      };
      await query('INSERT INTO forum VALUES(1,$1)',[settings]);
      await query("INSERT INTO migrations(name,details) VALUES('initial',$1)",[{imported:Boolean(source),synthetic,counts}]);
      console.log('Verified source rows including binary content',counts);
      if (dryRun) throw rollback;
    });
  } catch(e) { if (e!==rollback) throw e; }
}

if (process.argv[1] && import.meta.url===pathToFileURL(process.argv[1]).href) {
  try { await migrate({source:process.env.SIRIUS_IMPORT_SQLITE,dryRun:process.argv.includes('--dry-run')}); }
  catch (e) { console.error(e.code || e.message); process.exitCode=1; }
  finally { await pool.end(); }
}
