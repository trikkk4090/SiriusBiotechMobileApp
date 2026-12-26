// Internal operations for trusted server code. No HTTP listener or operator login.
import {query,one,rows,transaction,lock} from './database.mjs';
import {check,fail,digest,iso as nowIso,normalizeEmail,validateEmail} from './http.mjs';
import {forum,schedule,cancelFor} from './meetings.mjs';
import {localInbox} from './policy.mjs';

export function setAdmission(actor,email,action) {
  return transaction(()=>access(actor,{email,action}));
}

export function updateForum(actor,changes) {
  return transaction(()=>settings(actor,changes));
}

export async function revoke(user,reason,actor) {
  await cancelFor(user.id,reason,actor);
  await query('DELETE FROM sessions WHERE user_id=$1',[user.id]);
  await query('DELETE FROM email_challenges WHERE email=$1',[user.email]);
  await query('DELETE FROM mail_pending WHERE email=$1',[user.email]);
  await query('DELETE FROM pending_registrations WHERE email=$1',[user.email]);
  await lock('chat-order');
  await query(`INSERT INTO chat_changes(message_id) SELECT id FROM chat_messages WHERE $1 IN(sender_id,recipient_id)
    ON CONFLICT(message_id) DO UPDATE SET revision=excluded.revision`,[user.id]);
}

const audit=(actor,action,type,id)=>query('INSERT INTO admin_audit_log(actor_id,action,object_type,object_id,created_at) VALUES($1,$2,$3,$4,$5)',[actor,action,type,id,nowIso()]);
function ensureNotPurged(current) {
  if (current.purgedAt) fail(410,'PURGED','Данные форума ранее удалены.');
}
async function access(actor,b) {
  ensureNotPurged(await forum(true));
  const email=normalizeEmail(b.email);
  validateEmail(email);
  check(['grant','revoke','block','unblock'].includes(b.action),'Неверное действие.');
  await lock(email);
  if(b.action==='grant') await query('INSERT INTO admissions(email) VALUES($1) ON CONFLICT(email) DO UPDATE SET enabled=true',[email]);
  else await query('UPDATE admissions SET enabled=CASE WHEN $2=\'revoke\' THEN false ELSE enabled END,blocked=CASE WHEN $2=\'revoke\' THEN blocked ELSE $2=\'block\' END WHERE email=$1',[email,b.action]);
  const a=await one('SELECT * FROM admissions WHERE email=$1',email);
  check(a,'Адрес не найден.');
  const status=a.blocked?'blocked':a.enabled?'active':'revoked';
  const user=await one('UPDATE users SET account_status=$1 WHERE email=$2 AND account_status<>$1 RETURNING id,email',status,email);
  if(user&&status!=='active')await revoke(user,'Доступ участника закрыт',actor);
  if(status!=='active') {
    await query('DELETE FROM email_challenges WHERE email=$1',[email]);
    await query('DELETE FROM mail_pending WHERE email=$1',[email]);
  }
  await audit(actor,b.action,'admission',digest(email));
  return {ok:true};
}
async function settings(actor,b) {
  const prev=(await one('SELECT settings FROM forum WHERE id=1 FOR UPDATE')).settings;
  ensureNotPurged(prev);
  const next=Object.fromEntries(Object.keys(prev).map(k=>[k,b[k]??prev[k]]));
  next.openRegistration=b.openRegistration??prev.openRegistration??false;
  check(typeof next.openRegistration==='boolean' && !(localInbox && next.openRegistration),
    'Открытая регистрация недоступна в стенде с общим ящиком.');
  check((b.purgeAt==null || b.purgeAt==='') && !b.confirmPurge,'Автоматическое удаление данных отключено. Обновите страницу.');
  delete next.purgeAt;
  const arr=(xs,n,re)=>Array.isArray(xs)&&xs.length&&xs.length<=n&&xs.every(x=>typeof x==='string'&&re.test(x))&&new Set(xs).size===xs.length;
  check(arr(next.dates,31,/^\d{4}-\d\d-\d\d$/)&&next.dates.every(d=>Number.isFinite(Date.parse(d))&&new Date(d).toISOString().startsWith(d)),'Проверьте даты.');
  check(arr(next.tables,200,/^[\w-]{1,12}$/),'Проверьте номера столов.');
  check([next.open,next.close].every(t=>/^([01]\d|2[0-3]):(00|30)$/.test(t))&&next.open<next.close,'Проверьте часы работы.');
  for(const k of ['incoming','outgoing']){
    if(b[k]===null)next[k]=null;
    check(next[k]===null||Number.isSafeInteger(next[k])&&next[k]>0,'Лимит должен быть положительным.');
  }
  check(Array.isArray(next.closed)&&next.closed.length<=500&&next.closed.every(x=>x&&typeof x.startsAt==='string'&&Number.isFinite(Date.parse(x.startsAt))&&new Date(x.startsAt).toISOString()===x.startsAt&&(!x.table||next.tables.includes(x.table))),'Проверьте закрытые интервалы.');
  check(['policy','contact','retention','closeAt'].every(k=>typeof next[k]==='string')&&next.contact.trim()&&next.policy.trim()&&(!next.closeAt||Number.isFinite(Date.parse(next.closeAt))),'Проверьте контакт, условия и дату закрытия.');
  check(typeof next.draft==='boolean'&&(next.draft||next.retention.trim()),'Задайте срок хранения.');
  const widerAudience=!prev.openRegistration && next.openRegistration;
  next.policyVersion=prev.policyVersion+Number(widerAudience || ['policy','retention'].some(k=>prev[k]!==next[k]));
  const slots=new Map(schedule(next).map(s=>[s.startsAt,s.tables]));
  const busy=await rows("SELECT id,starts_at,table_id FROM meetings WHERE status IN ('pending','confirmed') AND starts_at>$1 FOR UPDATE",nowIso());
  const affected=busy.filter(m=>!slots.get(m.starts_at)?.includes(m.table_id)).map(m=>m.id);
  if(affected.length)fail(409,'BUSY','Сначала отмените затронутые встречи и заявки с причиной. Номера '+affected.join(', '));
  await query('UPDATE forum SET settings=$1',[next]);
  await audit(actor,'settings','forum','1');
  return next;
}
