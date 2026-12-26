CREATE TABLE IF NOT EXISTS users (
  id TEXT PRIMARY KEY, email TEXT NOT NULL UNIQUE, password_salt TEXT NOT NULL,
  password_hash TEXT NOT NULL, email_verified_at TEXT NOT NULL,
  account_status TEXT NOT NULL DEFAULT 'active', created_at TEXT NOT NULL, updated_at TEXT NOT NULL
);
CREATE TABLE IF NOT EXISTS profiles (
  user_id TEXT PRIMARY KEY REFERENCES users(id), full_name TEXT NOT NULL DEFAULT '',
  organization TEXT NOT NULL DEFAULT '', position_status TEXT NOT NULL DEFAULT '',
  category TEXT NOT NULL DEFAULT '', interests_json TEXT NOT NULL DEFAULT '[]',
  about TEXT NOT NULL DEFAULT '', phone TEXT NOT NULL DEFAULT '', phone_normalized TEXT NOT NULL DEFAULT '', email_visibility TEXT NOT NULL DEFAULT 'meeting', phone_visibility TEXT NOT NULL DEFAULT 'meeting', avatar_data BYTEA, avatar_mime_type TEXT, completed INTEGER NOT NULL DEFAULT 0, updated_at TEXT NOT NULL
);
CREATE TABLE IF NOT EXISTS email_challenges (
  email TEXT NOT NULL, purpose TEXT NOT NULL, code_hash TEXT NOT NULL,
  expires_at BIGINT NOT NULL, attempts INTEGER NOT NULL DEFAULT 0,
  sent_at BIGINT NOT NULL, payload_json TEXT NOT NULL DEFAULT '{}',
  PRIMARY KEY(email, purpose)
);
CREATE TABLE IF NOT EXISTS pending_registrations (
  email TEXT PRIMARY KEY, password_salt TEXT NOT NULL, password_hash TEXT NOT NULL, created_at TEXT NOT NULL
);
CREATE TABLE IF NOT EXISTS mail_pending (
  email text NOT NULL, purpose text NOT NULL, attempt text NOT NULL,
  reserved_at bigint NOT NULL, PRIMARY KEY(email,purpose)
);
CREATE TABLE IF NOT EXISTS sessions (
  token_hash TEXT PRIMARY KEY, user_id TEXT NOT NULL REFERENCES users(id),
  expires_at BIGINT NOT NULL, created_at TEXT NOT NULL
);
CREATE TABLE IF NOT EXISTS admin_audit_log (
  id SERIAL PRIMARY KEY, actor_id TEXT NOT NULL, action TEXT NOT NULL,
  object_type TEXT NOT NULL, object_id TEXT NOT NULL, created_at TEXT NOT NULL, details_json TEXT NOT NULL DEFAULT '{}'
);
CREATE TABLE IF NOT EXISTS local_content (
  kind TEXT NOT NULL CHECK(kind IN ('posts', 'sessions')),
  id TEXT NOT NULL, payload_json TEXT NOT NULL, updated_at TEXT NOT NULL,
  PRIMARY KEY(kind, id)
);
CREATE TABLE IF NOT EXISTS program_favorites (
  user_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  session_id TEXT NOT NULL,
  PRIMARY KEY(user_id, session_id)
);
CREATE TABLE IF NOT EXISTS chat_messages (
  id SERIAL PRIMARY KEY,
  sender_id TEXT NOT NULL REFERENCES users(id),
  recipient_id TEXT NOT NULL REFERENCES users(id),
  client_id TEXT NOT NULL,
  body TEXT NOT NULL,
  sent_at TEXT NOT NULL,
  edited_at TEXT,
  deleted_at TEXT,
  original_body_hash TEXT,
  CHECK(sender_id <> recipient_id),
  UNIQUE(sender_id, client_id)
);
CREATE INDEX IF NOT EXISTS idx_chat_sender ON chat_messages(sender_id, id);
CREATE INDEX IF NOT EXISTS idx_chat_recipient ON chat_messages(recipient_id, id);
CREATE TABLE IF NOT EXISTS chat_media (
  message_id INTEGER PRIMARY KEY REFERENCES chat_messages(id) ON DELETE CASCADE,
  mime_type TEXT NOT NULL,
  content_hash TEXT NOT NULL,
  content BYTEA NOT NULL
);
CREATE TABLE IF NOT EXISTS chat_changes (
  revision SERIAL PRIMARY KEY,
  message_id INTEGER NOT NULL UNIQUE REFERENCES chat_messages(id) ON DELETE CASCADE
);
CREATE INDEX IF NOT EXISTS idx_sessions_user ON sessions(user_id);

CREATE UNIQUE INDEX IF NOT EXISTS profile_phone ON profiles(phone_normalized) WHERE phone_normalized <> '';
CREATE TABLE IF NOT EXISTS migrations (name text PRIMARY KEY, applied_at timestamptz DEFAULT now(), details jsonb);
CREATE TABLE IF NOT EXISTS admissions (email text PRIMARY KEY, enabled boolean DEFAULT true NOT NULL, blocked boolean DEFAULT false NOT NULL);
CREATE TABLE IF NOT EXISTS consents (user_id text REFERENCES users PRIMARY KEY, version text NOT NULL, accepted_at timestamptz DEFAULT now());
CREATE TABLE IF NOT EXISTS rate_events (id serial PRIMARY KEY, kind text NOT NULL,subject text NOT NULL,at bigint NOT NULL);
CREATE INDEX IF NOT EXISTS rate_subject ON rate_events(kind,subject,at);
CREATE TABLE IF NOT EXISTS password_locks (subject text PRIMARY KEY, until bigint NOT NULL);
CREATE TABLE IF NOT EXISTS forum (id integer PRIMARY KEY CHECK(id=1), settings jsonb NOT NULL);
CREATE TABLE IF NOT EXISTS meetings (
  id serial PRIMARY KEY, requester_id text NOT NULL REFERENCES users, recipient_id text NOT NULL REFERENCES users,
  client_id text NOT NULL, starts_at text NOT NULL, table_id text NOT NULL, topic text NOT NULL,
  status text NOT NULL CHECK(status IN ('pending','confirmed','completed','declined','withdrawn','cancelled','expired')),
  proposer text REFERENCES users, note text NOT NULL DEFAULT '', reason text NOT NULL DEFAULT '',
  version integer NOT NULL DEFAULT 1, created_at timestamptz DEFAULT now(), changed_at timestamptz DEFAULT now(),
  actor text NOT NULL DEFAULT 'migration', CHECK(requester_id<>recipient_id),
  CHECK(proposer IS NULL OR proposer IN (requester_id,recipient_id)), UNIQUE(requester_id,client_id)
);
CREATE UNIQUE INDEX IF NOT EXISTS pending_pair ON meetings(least(requester_id,recipient_id), greatest(requester_id,recipient_id)) WHERE status='pending';
CREATE INDEX IF NOT EXISTS outgoing ON meetings(requester_id,starts_at);
CREATE INDEX IF NOT EXISTS incoming ON meetings(recipient_id,starts_at);
CREATE INDEX IF NOT EXISTS due_meetings ON meetings(starts_at) WHERE status IN ('pending','confirmed');
CREATE TABLE IF NOT EXISTS resources (
  starts_at text, resource text, meeting_id integer REFERENCES meetings ON DELETE CASCADE, PRIMARY KEY(starts_at,resource)
);
CREATE INDEX IF NOT EXISTS by_meeting ON resources(meeting_id);
CREATE TABLE IF NOT EXISTS unavailable (
  user_id text REFERENCES users, starts_at text, PRIMARY KEY(user_id,starts_at)
);
CREATE TABLE IF NOT EXISTS blocks (owner_id text REFERENCES users, peer_id text REFERENCES users, PRIMARY KEY(owner_id,peer_id),CHECK(owner_id<>peer_id));
CREATE TABLE IF NOT EXISTS meeting_events (
  meeting_id integer REFERENCES meetings, version integer, actor text NOT NULL, action text NOT NULL,
  starts_at text NOT NULL, table_id text NOT NULL, reason text, at timestamptz DEFAULT now(), PRIMARY KEY(meeting_id,version)
);
CREATE TABLE IF NOT EXISTS meeting_requests (
  user_id text REFERENCES users, client_id text, meeting_id integer REFERENCES meetings, payload jsonb NOT NULL, PRIMARY KEY(user_id,client_id)
);
CREATE TABLE IF NOT EXISTS notices (
  id serial PRIMARY KEY, user_id text REFERENCES users, meeting_id integer REFERENCES meetings, version integer, action text,
  at timestamptz DEFAULT now(), seen boolean DEFAULT false, UNIQUE(user_id,meeting_id,version,action)
);
CREATE INDEX IF NOT EXISTS by_recipient ON notices(user_id,id DESC);
ALTER TABLE notices ADD COLUMN IF NOT EXISTS message_id integer;
ALTER TABLE notices ADD COLUMN IF NOT EXISTS program_id text;
ALTER TABLE notices ADD COLUMN IF NOT EXISTS program_start bigint;
ALTER TABLE notices ADD COLUMN IF NOT EXISTS program_title text;
CREATE UNIQUE INDEX IF NOT EXISTS notice_message ON notices(message_id) WHERE message_id IS NOT NULL;
CREATE UNIQUE INDEX IF NOT EXISTS notice_program ON notices(user_id,program_id,program_start,action)
  WHERE program_id IS NOT NULL;
CREATE INDEX IF NOT EXISTS unread_notices ON notices(user_id) WHERE NOT seen;
ALTER TABLE program_favorites ADD COLUMN IF NOT EXISTS added_ms bigint NOT NULL DEFAULT 0;
ALTER TABLE program_favorites ADD COLUMN IF NOT EXISTS start_ms bigint;
ALTER TABLE program_favorites ADD COLUMN IF NOT EXISTS title text;
ALTER TABLE program_favorites ADD COLUMN IF NOT EXISTS last_minutes integer;
CREATE INDEX IF NOT EXISTS upcoming_favorites ON program_favorites(start_ms);
CREATE OR REPLACE FUNCTION record_meeting() RETURNS trigger LANGUAGE plpgsql AS $$
DECLARE
  event_type text := NEW.status;
BEGIN
  IF TG_OP='UPDATE' THEN
    DELETE FROM resources WHERE meeting_id=NEW.id;
    IF NEW.status='pending' THEN event_type:='counter'; END IF;
  END IF;
  IF NEW.status IN ('pending','confirmed') THEN
    INSERT INTO resources VALUES
      (NEW.starts_at,'user:'||NEW.requester_id,NEW.id),
      (NEW.starts_at,'user:'||NEW.recipient_id,NEW.id),
      (NEW.starts_at,'table:'||NEW.table_id,NEW.id);
  END IF;
  INSERT INTO meeting_events(meeting_id,version,actor,action,starts_at,table_id,reason)
    VALUES(NEW.id,NEW.version,NEW.actor,event_type,NEW.starts_at,NEW.table_id,NEW.reason);
  IF NEW.actor <> 'migration' THEN
    INSERT INTO notices(user_id,meeting_id,version,action)
      VALUES (NEW.requester_id,NEW.id,NEW.version,event_type),(NEW.recipient_id,NEW.id,NEW.version,event_type);
  END IF;
  RETURN NEW;
END $$;
CREATE OR REPLACE TRIGGER meeting_history AFTER INSERT OR UPDATE OF status,starts_at,table_id ON meetings
FOR EACH ROW EXECUTE FUNCTION record_meeting();
CREATE OR REPLACE FUNCTION notify_changes() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  IF TG_TABLE_NAME='meetings' THEN
    PERFORM pg_notify('sirius_changes','pair:'||NEW.requester_id||':'||NEW.recipient_id);
  ELSE
    PERFORM pg_notify('sirius_changes',TG_TABLE_NAME);
  END IF;
  RETURN NULL;
END $$;
CREATE OR REPLACE TRIGGER profile_changes AFTER INSERT OR UPDATE OR DELETE ON profiles FOR EACH STATEMENT EXECUTE FUNCTION notify_changes();
CREATE OR REPLACE TRIGGER user_changes AFTER UPDATE OF account_status ON users FOR EACH STATEMENT EXECUTE FUNCTION notify_changes();
CREATE OR REPLACE TRIGGER booking_changes AFTER INSERT OR UPDATE ON meetings FOR EACH ROW EXECUTE FUNCTION notify_changes();
CREATE OR REPLACE TRIGGER block_changes AFTER INSERT OR DELETE ON blocks FOR EACH STATEMENT EXECUTE FUNCTION notify_changes();

CREATE TABLE IF NOT EXISTS drafts(user_id text PRIMARY KEY REFERENCES users, data jsonb NOT NULL);
CREATE INDEX IF NOT EXISTS rate_time ON rate_events(at);
CREATE INDEX IF NOT EXISTS reverse_blocks ON blocks(peer_id);
CREATE INDEX IF NOT EXISTS daily_outgoing ON meetings(requester_id,created_at);

CREATE OR REPLACE VIEW active_profiles AS
  SELECT p.* FROM profiles p JOIN users u ON u.id=p.user_id
  JOIN admissions a ON a.email=u.email JOIN consents c ON c.user_id=u.id
  WHERE u.account_status='active' AND a.enabled AND NOT a.blocked AND p.completed=1
    AND c.version=(SELECT settings->>'policyVersion' FROM forum WHERE id=1);
CREATE OR REPLACE TRIGGER policy_changes AFTER UPDATE ON forum FOR EACH STATEMENT EXECUTE FUNCTION notify_changes();

-- Serialise positions per recipient. A global sequence could skip an earlier,
-- still uncommitted delivery when two transactions finish in reverse order.
CREATE TABLE IF NOT EXISTS push_heads (
  user_id text PRIMARY KEY REFERENCES users ON DELETE CASCADE, pos bigint NOT NULL
);
CREATE TABLE IF NOT EXISTS push_events (
  user_id text REFERENCES users ON DELETE CASCADE, pos bigint NOT NULL, action text NOT NULL,
  message_id integer, notice_id integer, created_at timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY(user_id,pos)
);
CREATE INDEX IF NOT EXISTS push_expiry ON push_events(created_at);
CREATE OR REPLACE FUNCTION enqueue_push() RETURNS trigger LANGUAGE plpgsql AS $$
DECLARE
  position_id bigint;
BEGIN
  INSERT INTO push_heads(user_id,pos) VALUES(NEW.user_id,1)
    ON CONFLICT(user_id) DO UPDATE SET pos=push_heads.pos+1 RETURNING pos INTO position_id;
  INSERT INTO push_events(user_id,pos,action,message_id,notice_id)
    VALUES(NEW.user_id,position_id,NEW.action,NEW.message_id,NEW.id);
  PERFORM pg_notify('sirius_changes','push:'||NEW.user_id);
  RETURN NULL;
END $$;
CREATE OR REPLACE TRIGGER meeting_push AFTER INSERT ON notices FOR EACH ROW EXECUTE FUNCTION enqueue_push();
CREATE OR REPLACE FUNCTION notify_chat_recipient() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  -- A first-time SQLite import restores history, not new messages.
  IF NOT EXISTS (SELECT 1 FROM migrations WHERE name='initial') THEN RETURN NULL; END IF;
  INSERT INTO notices(user_id,message_id,action) VALUES(NEW.recipient_id,NEW.id,'message');
  RETURN NULL;
END $$;
CREATE OR REPLACE TRIGGER chat_push AFTER INSERT ON chat_messages FOR EACH ROW
  WHEN (NEW.deleted_at IS NULL) EXECUTE FUNCTION notify_chat_recipient();
