import { deliverPush, pushPage, wakePush } from '../push.mjs';
import { scheduleProgram, startMillis } from '../program.mjs';

function addColumns(db,table,columns) {
  const existing = db.prepare('PRAGMA table_info('+table+')').all().map(c=>c.name);
  for (const [field,type] of Object.entries(columns))
    if (!existing.includes(field)) db.exec('ALTER TABLE '+table+' ADD COLUMN '+field+' '+type);
}

// Expert runs a single SQLite writer. TEMP triggers belong to this connection
// so opening the file in an offline maintenance tool needs no JS functions.
export function demoPush(db, getAuth, send, fail, publishedContent) {
  db.function('push_signal', id => {
    queueMicrotask(() => wakePush(id));
    return null;
  });
  db.exec(`
    CREATE TABLE IF NOT EXISTS demo_push (
      id INTEGER PRIMARY KEY AUTOINCREMENT, user_id TEXT NOT NULL,
      action TEXT NOT NULL, message_id INTEGER, at INTEGER NOT NULL DEFAULT (unixepoch())
    );
    CREATE INDEX IF NOT EXISTS demo_push_recipient ON demo_push(user_id,id);
  `);
  addColumns(db,'demo_push',{seen:'INTEGER NOT NULL DEFAULT 0',meeting_id:'INTEGER',program_id:'TEXT',program_start:'INTEGER',title:'TEXT'});
  addColumns(db,'program_favorites',{start_ms:'INTEGER',title:'TEXT',added_ms:'INTEGER NOT NULL DEFAULT 0'});
  db.exec(`
    CREATE UNIQUE INDEX IF NOT EXISTS demo_reminder ON demo_push(user_id,program_id,program_start,action);
    CREATE TEMP TRIGGER demo_wake AFTER INSERT ON demo_push BEGIN
      SELECT push_signal(NEW.user_id);
    END;
    CREATE TEMP TRIGGER demo_message AFTER INSERT ON chat_messages BEGIN
      INSERT INTO demo_push(user_id,action,message_id) VALUES(NEW.recipient_id,'message',NEW.id);
    END;
    CREATE TEMP TRIGGER demo_invitation AFTER INSERT ON meetings BEGIN
      INSERT INTO demo_push(user_id,action,meeting_id) VALUES(NEW.requester_id,NEW.status,NEW.id),(NEW.recipient_id,NEW.status,NEW.id);
    END;
    CREATE TEMP TRIGGER demo_change AFTER UPDATE OF status,starts_at,table_id ON meetings
    WHEN NEW.status<>OLD.status OR NEW.starts_at<>OLD.starts_at OR NEW.table_id<>OLD.table_id BEGIN
      INSERT INTO demo_push(user_id,action,meeting_id) VALUES(NEW.requester_id,NEW.status,NEW.id),(NEW.recipient_id,NEW.status,NEW.id);
    END;
  `);
  const head = db.prepare('SELECT coalesce(max(id),0) AS pos FROM demo_push WHERE user_id=?');
  const events = db.prepare(`SELECT e.id, e.title AS programTitle, CASE WHEN e.message_id IS NOT NULL AND
    (c.id IS NULL OR c.deleted_at IS NOT NULL) THEN NULL
    WHEN e.program_id IS NOT NULL AND NOT EXISTS(SELECT 1 FROM program_favorites f
      WHERE f.user_id=e.user_id AND f.session_id=e.program_id AND f.start_ms=e.program_start
      AND f.added_ms<=f.start_ms-CASE e.action WHEN 'program15' THEN 900000 ELSE 300000 END
      AND f.start_ms>unixepoch()*1000+CASE e.action WHEN 'program15' THEN 300000 ELSE 0 END) THEN NULL
    ELSE e.action END AS action
    FROM demo_push e LEFT JOIN chat_messages c ON c.id=e.message_id
    WHERE e.user_id=? AND e.id>? AND e.at>unixepoch()-86400 ORDER BY e.id LIMIT 50`);
  const clean = db.prepare('DELETE FROM demo_push WHERE seen=1 AND at<=unixepoch()-2592000');
  setInterval(() => clean.run(), 900000).unref();
  const update = db.prepare('UPDATE program_favorites SET start_ms=?,title=? WHERE session_id=?');
  const insert = db.prepare(`INSERT OR IGNORE INTO demo_push(user_id,program_id,program_start,title,action)
    SELECT user_id,session_id,start_ms,title,? FROM program_favorites
    WHERE start_ms>? AND start_ms<=? AND added_ms<=start_ms-?`);
  scheduleProgram({
    hasFavorites: ()=>db.prepare('SELECT 1 FROM program_favorites LIMIT 1').get(),
    async refresh() {
      const {sessions} = await publishedContent('sessions');
      const lookup = new Map(sessions.map(s=>[s.id,s]));
      for (const row of db.prepare('SELECT DISTINCT session_id FROM program_favorites').all()) {
        const s=lookup.get(row.session_id);
        update.run(s ? startMillis(s) : null,s?.title ?? null,row.session_id);
      }
    },
    deliver(now) {
      insert.run('program15',now+300000,now+900000,900000);
      insert.run('program5',now,now+300000,300000);
    }
  });
  const read = (id, after) => after === null
    ? {next:head.get(id).pos, events:[]} : pushPage(events.all(id,after),after);
  return (req,res,url) => {
    const authorize = () => getAuth(req, {renew:false});
    return deliverPush(res,url,authorize().id,{read,authorize,send,fail});
  };
}

export function demoNotices(db,id,countOnly) {
  const visible = ' FROM demo_push e LEFT JOIN chat_messages c ON c.id=e.message_id ';
  const where = ' WHERE e.user_id=? AND (e.message_id IS NULL OR (c.id IS NOT NULL AND c.deleted_at IS NULL)) ';
  if (countOnly) return db.prepare('SELECT count(*) AS unread'+visible+where+'AND e.seen=0').get(id);
  const notices=db.prepare(`SELECT e.id,e.action,e.seen,e.program_id AS sessionId,
    coalesce(e.title,m.topic,'') AS topic,coalesce(m.table_id,'') AS tableId,
    coalesce(m.starts_at,c.sent_at,strftime('%Y-%m-%dT%H:%M:%SZ',coalesce(e.program_start/1000,e.at),'unixepoch')) AS startsAt,
    coalesce(p.full_name,'') AS peer,p.user_id AS peerId,p.organization,p.avatar_data IS NOT NULL AS hasAvatar`+
    visible+`LEFT JOIN meetings m ON m.id=e.meeting_id LEFT JOIN profiles p ON p.user_id=coalesce(c.sender_id,
      CASE WHEN m.requester_id=e.user_id THEN m.recipient_id ELSE m.requester_id END)`+where+'ORDER BY e.id DESC LIMIT 200').all(id);
  return {notices:notices.map(n=>({...n,seen:!!n.seen,hasAvatar:!!n.hasAvatar}))};
}
