import { deliverPush, pushPage, wakePush } from '../push.mjs';

// Expert runs a single SQLite writer. TEMP triggers belong to this connection
// so opening the file in an offline maintenance tool needs no JS functions.
export function demoPush(db, getAuth, send, fail) {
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
    CREATE TEMP TRIGGER demo_wake AFTER INSERT ON demo_push BEGIN
      SELECT push_signal(NEW.user_id);
    END;
    CREATE TEMP TRIGGER demo_message AFTER INSERT ON chat_messages BEGIN
      INSERT INTO demo_push(user_id,action,message_id) VALUES(NEW.recipient_id,'message',NEW.id);
    END;
    CREATE TEMP TRIGGER demo_invitation AFTER INSERT ON meetings BEGIN
      INSERT INTO demo_push(user_id,action) VALUES(NEW.requester_id,NEW.status),(NEW.recipient_id,NEW.status);
    END;
    CREATE TEMP TRIGGER demo_change AFTER UPDATE OF status,starts_at,table_id ON meetings
    WHEN NEW.status<>OLD.status OR NEW.starts_at<>OLD.starts_at OR NEW.table_id<>OLD.table_id BEGIN
      INSERT INTO demo_push(user_id,action) VALUES(NEW.requester_id,NEW.status),(NEW.recipient_id,NEW.status);
    END;
  `);
  const head = db.prepare('SELECT coalesce(max(id),0) AS pos FROM demo_push WHERE user_id=?');
  const events = db.prepare(`SELECT e.id, CASE WHEN e.message_id IS NOT NULL AND
    (c.id IS NULL OR c.deleted_at IS NOT NULL) THEN NULL ELSE e.action END AS action
    FROM demo_push e LEFT JOIN chat_messages c ON c.id=e.message_id
    WHERE e.user_id=? AND e.id>? AND e.at>unixepoch()-86400 ORDER BY e.id LIMIT 50`);
  const clean = db.prepare('DELETE FROM demo_push WHERE at<=unixepoch()-86400');
  setInterval(() => clean.run(), 900000).unref();
  const read = (id, after) => after === null
    ? {next:head.get(id).pos, events:[]} : pushPage(events.all(id,after),after);
  return (req,res,url) => {
    const authorize = () => getAuth(req, {renew:false});
    return deliverPush(res,url,authorize().id,{read,authorize,send,fail});
  };
}
