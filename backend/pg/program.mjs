import { one, query, rows } from './database.mjs';
import { publishedContent } from './content.mjs';
import { scheduleProgram, startMillis } from '../program.mjs';

export async function refreshSchedule() {
  const {sessions} = await publishedContent('sessions');
  const schedule = Object.fromEntries(sessions.map(s=>[s.id,{title:s.title,start:startMillis(s)}]));
  // A missing session was unpublished. A changed start time needs new reminders.
  await query(`UPDATE program_favorites f SET
    start_ms=($1::jsonb->f.session_id->>'start')::bigint,
    title=$1::jsonb->f.session_id->>'title',
    last_minutes=CASE WHEN start_ms=($1::jsonb->f.session_id->>'start')::bigint THEN last_minutes END
    WHERE start_ms IS DISTINCT FROM ($1::jsonb->f.session_id->>'start')::bigint
       OR title IS DISTINCT FROM ($1::jsonb->f.session_id->>'title')`,[schedule]);
}

export async function deliverProgram(now) {
  // Mark and enqueue in one statement. Never replay a threshold that passed
  // before the bookmark was created. A unique index also protects re-bookmarks.
  await query(`WITH due AS (
    UPDATE program_favorites f SET last_minutes=CASE WHEN start_ms<=$1::bigint+300000 THEN 5 ELSE 15 END
    WHERE start_ms>$1 AND start_ms<=$1::bigint+900000
      AND ((start_ms<=$1::bigint+300000 AND added_ms<=start_ms-300000 AND last_minutes IS DISTINCT FROM 5)
        OR (start_ms>$1::bigint+300000 AND added_ms<=start_ms-900000 AND last_minutes IS NULL))
      AND EXISTS(SELECT FROM active_profiles p WHERE p.user_id=f.user_id)
    RETURNING user_id,session_id,title,start_ms,last_minutes)
    INSERT INTO notices(user_id,action,program_id,program_title,program_start)
    SELECT user_id,'program'||last_minutes,session_id,title,start_ms FROM due
    ORDER BY user_id,session_id ON CONFLICT DO NOTHING`,[now]);
}

export function startProgramClock() {
  scheduleProgram({
    hasFavorites: () => one('SELECT 1 FROM program_favorites LIMIT 1'),
    refresh: refreshSchedule, deliver: deliverProgram
  });
}

const visible = `n.user_id=$1 AND (n.message_id IS NULL OR EXISTS(
  SELECT 1 FROM chat_messages c WHERE c.id=n.message_id AND c.recipient_id=$1 AND c.deleted_at IS NULL
    AND NOT EXISTS(SELECT 1 FROM blocks WHERE (owner_id=$1 AND peer_id=c.sender_id)
      OR (owner_id=c.sender_id AND peer_id=$1))))`;

export async function noticePage(id, countOnly) {
  if (countOnly) return one('SELECT count(*)::int AS unread FROM notices n WHERE NOT n.seen AND '+visible,id);
  const notices = await rows(`SELECT n.id,n.action,n.at,n.seen,n.meeting_id AS "meetingId",
    n.program_id AS "sessionId", coalesce(e.starts_at,
      to_char(to_timestamp(n.program_start/1000.0) AT TIME ZONE 'UTC','YYYY-MM-DD"T"HH24:MI:SS"Z"'),c.sent_at) AS "startsAt",
    coalesce(e.table_id,'') AS "tableId",coalesce(e.reason,'') AS reason,
    coalesce(n.program_title,m.topic,'') AS topic,
    CASE WHEN n.program_id IS NULL THEN coalesce(p.full_name,'Участник недоступен') ELSE '' END AS peer,
    p.user_id AS "peerId",coalesce(p.organization,'') AS organization,p.avatar_data IS NOT NULL AS "hasAvatar"
    FROM notices n LEFT JOIN meetings m ON m.id=n.meeting_id
    LEFT JOIN meeting_events e ON e.meeting_id=n.meeting_id AND e.version=n.version
    LEFT JOIN chat_messages c ON c.id=n.message_id
    LEFT JOIN active_profiles p ON p.user_id=coalesce(c.sender_id,CASE WHEN m.requester_id=$1 THEN m.recipient_id ELSE m.requester_id END)
    WHERE `+visible+' ORDER BY n.id DESC LIMIT 200',id);
  return {notices};
}
