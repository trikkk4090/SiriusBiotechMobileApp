import {appendFileSync, lstatSync, readFileSync, constants} from 'node:fs';
import {one, query} from './database.mjs';
import {requireEncrypted} from '../storage.mjs';

// The ledger must survive restoring the PostgreSQL volume. Its first line
// binds it to one installation. It never contains emails, tokens or messages.
const file = process.env.SIRIUS_DELETION_LOG;
const uuid = /^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/;
const userId = /^[a-f0-9]{32}$/;
const production = process.env.NODE_ENV === 'production';
if (production && !file) throw Error('Missing PostgreSQL deletion ledger');

export function ledger() {
  if (!file) return null;
  if (production) requireEncrypted(file);
  if (!lstatSync(file).isFile()) throw Error('Expected a regular deletion ledger');
  const lines=readFileSync(file,'utf8').split('\n');
  const id=lines.shift();
  if (!uuid.test(id) || lines.pop() !== '') throw Error('Missing or incomplete ledger');
  const events=lines.map(line=>JSON.parse(line));
  for (const e of events) {
    if (e.type==='user' && userId.test(e.id)) continue;
    if (e.type==='message' && userId.test(e.sender) && Number.isSafeInteger(e.id)) continue;
    if (e.type==='deadline' && Number.isFinite(Date.parse(e.at))) continue;
    if (e.type==='purge') continue;
    throw Error('Unknown deletion ledger record');
  }
  return {id,events};
}

export function remember(event) {
  if (!file) return;
  // A lost ledger must not silently restart with a new history.
  if (!lstatSync(file).isFile()) throw Error('Missing ledger');
  appendFileSync(file,JSON.stringify(event)+'\n',{flush:true, flag:constants.O_WRONLY|constants.O_APPEND|constants.O_NOFOLLOW});
}

export async function bindLedger() {
  const current=ledger();
  const previous=await one("SELECT details FROM migrations WHERE name='ledger'");
  if (previous && previous.details.id!==current?.id) throw Error('Wrong or missing deletion ledger');
  if (current && !previous) {
    if(current.events.length) throw Error('Restore the matching PostgreSQL database');
    await query("INSERT INTO migrations(name,details) VALUES('ledger',$1)",[{id:current.id}]);
  }
}

export async function eraseUser(id) {
  const user=await one("SELECT email FROM users WHERE id=$1 AND account_status<>'deleted' FOR UPDATE",id);
  if (!user) return;
  for(const table of ['sessions','profiles','drafts','program_favorites','unavailable','consents','push_events','push_heads','notices'])
    await query('DELETE FROM '+table+' WHERE user_id=$1',[id]);
  for(const table of ['email_challenges','pending_registrations','mail_pending','admissions'])
    await query('DELETE FROM '+table+' WHERE email=$1',[user.email]);
  await query('DELETE FROM blocks WHERE $1 IN(owner_id,peer_id)',[id]);
  await query('DELETE FROM chat_media WHERE message_id IN (SELECT id FROM chat_messages WHERE sender_id=$1)',[id]);
  await query("UPDATE chat_messages SET body='',original_body_hash=NULL,deleted_at=coalesce(deleted_at,$2) WHERE sender_id=$1",
    [id,new Date().toISOString()]);
  await query(`UPDATE users SET email='deleted+'||id||'@invalid.local',password_hash='',password_salt='',
    account_status='deleted',updated_at=$2 WHERE id=$1`,[id,new Date().toISOString()]);
}

// Only the offline restore command calls this. No old login, PIN or pending
// delivery may survive recovery, even when the account has not been erased.
export async function replay(events) {
  await query('DELETE FROM sessions; DELETE FROM email_challenges; DELETE FROM pending_registrations; DELETE FROM mail_pending');
  for(const e of events) {
    if(e.type==='purge') throw Error('This installation has reached its retention deadline');
    // Legacy schedules are inert. Completed deletions still have to be replayed.
    if(e.type==='deadline') continue;
    if(e.type==='user') {
      await query(`UPDATE meetings SET status='cancelled',actor='system',version=version+1,changed_at=now()
        WHERE $1 IN(requester_id,recipient_id) AND status IN ('pending','confirmed')`,[e.id]);
      await eraseUser(e.id);
    } else if(e.type==='message') {
      const removed=await one(`UPDATE chat_messages SET body='',original_body_hash=NULL,deleted_at=$3
        WHERE id=$1 AND sender_id=$2 RETURNING id`,e.id,e.sender,new Date().toISOString());
      if(removed) await query('DELETE FROM chat_media WHERE message_id=$1',[e.id]);
    }
  }
}
