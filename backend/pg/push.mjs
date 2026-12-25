import { one, rows } from './database.mjs';
import { authenticate } from './auth.mjs';
import { fail, iso, send } from './http.mjs';
import { deliverPush, pushPage } from '../push.mjs';

async function read(id, after) {
  if (after === null) {
    const head = await one('SELECT pos FROM push_heads WHERE user_id=$1', id);
    return {next: Number(head?.pos || 0), events: []};
  }
  const batch = await rows(`SELECT e.pos::float8 AS id, n.program_title AS "programTitle",
    CASE WHEN e.action='message' AND (c.id IS NULL OR c.deleted_at IS NOT NULL OR EXISTS(
      SELECT 1 FROM blocks WHERE (owner_id=$1 AND peer_id=c.sender_id) OR (owner_id=c.sender_id AND peer_id=$1)))
      THEN NULL
    WHEN e.action IN ('program15','program5') AND NOT EXISTS(
      SELECT 1 FROM program_favorites f WHERE f.user_id=e.user_id AND f.session_id=n.program_id
      AND f.start_ms=n.program_start AND f.added_ms<=n.program_start-
        CASE e.action WHEN 'program15' THEN 900000 ELSE 300000 END
        AND f.start_ms>$4::bigint+CASE e.action WHEN 'program15' THEN 300000 ELSE 0 END)
      THEN NULL
    WHEN e.action='reminder' AND NOT EXISTS(
      SELECT 1 FROM meetings m WHERE m.id=n.meeting_id AND n.version=m.version AND m.status='confirmed' AND m.starts_at>$3)
      THEN NULL
    ELSE e.action END AS action
    FROM push_events e LEFT JOIN chat_messages c ON c.id=e.message_id
    LEFT JOIN notices n ON n.id=e.notice_id AND n.user_id=e.user_id
    WHERE e.user_id=$1 AND e.pos>$2 AND e.created_at>now()-interval '24 hours'
    ORDER BY e.pos LIMIT 50`,id,after,iso(),Date.now());
  return pushPage(batch, after);
}

export async function push(req, res, url) {
  const authorize = () => authenticate(req, true, false, false);
  const {id} = await authorize();
  return deliverPush(res, url, id, {read, authorize, send, fail});
}
