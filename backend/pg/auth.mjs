import {randomBytes, randomInt, timingSafeEqual, scrypt} from 'node:crypto';
import {promisify} from 'node:util';
import {mailer as smtp} from '../mail.mjs';
import {query,one,transaction,lock} from './database.mjs';
import {iso,fail,digest,normalizeEmail,validateEmail,check} from './http.mjs';
import {forum,cancelFor} from './meetings.mjs';

export const localInbox=process.env.NODE_ENV==='development' && process.env.SIRIUS_LOCAL_INBOX==='true';
const mailer=localInbox?(await import('../demo/stand.mjs')).demoMailer(false):smtp;
const pepper=process.env.CHALLENGE_PEPPER;
if(!pepper) throw Error('CHALLENGE_PEPPER required');
const hashCode=c=>digest(pepper+':'+c);
const lifetime=30*86400000;
const derive=promisify(scrypt);
const options={N:32768,r:8,p:3,maxmem:67108864};
const salt=()=>randomBytes(16).toString('hex');
async function setPassword(user,password) {
  const key=salt();
  const hash='v2:'+(await derive(password,key,64,options)).toString('hex');
  await query('UPDATE users SET password_salt=$1,password_hash=$2,updated_at=$3 WHERE id=$4',[key,hash,iso(),user.id]);
  user.password_hash=hash;
}
function validatePassword(b) {
  check(typeof b.newPassword==='string' && b.newPassword.length>=12 && b.newPassword.length<=128,'Введите от 12 до 128 символов.');
  check(b.newPassword===b.repeat,'Пароли не совпадают.');
}
const count=async(k,s,ms)=>Number((await one('SELECT count(*) n FROM rate_events WHERE kind=$1 AND subject=$2 AND at>$3',k,s,Date.now()-ms)).n);
const add=(k,s)=>query('INSERT INTO rate_events(kind,subject,at) VALUES($1,$2,$3)',[k,s,Date.now()]);
export async function network(req,k) {
  const ip=digest(req.socket.remoteAddress||'unknown');
  await transaction(async()=>{
    await lock(k+ip);
    if(await count(k,ip,60000)>=120) fail(429,'NETWORK_RATE_LIMITED','Слишком много запросов. Попробуйте позже.');
    await add(k,ip);
  });
}
async function verifyPassword(email,password,user) {
  const key=digest(email);
  if(await one('SELECT 1 FROM password_locks WHERE subject=$1 AND until>$2',key,Date.now()))
    fail(429,'LOGIN_RATE_LIMITED','Попробуйте позже или войдите по коду.');
  const valid=typeof password==='string' && password.length>0 && password.length<=128;
  const hash=user?.password_hash||'v2:';
  const modern=hash.startsWith('v2:');
  const actual=await derive(valid?password:'',user?.password_salt||salt(),64,modern?options:{});
  const expected=Buffer.from(modern?hash.slice(3):hash,'hex');
  const ok=valid && expected.length===64 && timingSafeEqual(actual,expected);
  if(!ok) await add('password',key);
  if(ok || await count('password',key,900000)>=5){
    await query("DELETE FROM rate_events WHERE kind='password' AND subject=$1",[key]);
    if(!ok) await query('INSERT INTO password_locks VALUES($1,$2) ON CONFLICT(subject) DO UPDATE SET until=excluded.until',[key,Date.now()+900000]);
  }
  if(ok&&!modern) await setPassword(user,password);
  return ok;
}
function open(settings) {
  if(settings.closeAt && Date.parse(settings.closeAt)<=Date.now()) fail(403,'CLOSED','Доступ к форуму закрыт. '+settings.contact);
}
async function admitted(email,quiet=false) {
  const settings=await forum();
  open(settings);
  const ok=await one('SELECT 1 FROM admissions WHERE email=$1 AND enabled AND NOT blocked',email);
  if(!ok&&!quiet) fail(403,'NOT_ADMITTED','Нет допуска. Обратитесь к организатору. '+settings.contact);
  return !!ok;
}
async function issue(req,email,purpose) {
  await network(req,'mail-ip');
  const subject=digest(email), code=String(randomInt(100000,1000000));
  await transaction(async()=>{
    await lock(email);
    await admitted(email);
    if(purpose!=='verify'&&!await one("SELECT 1 FROM users WHERE email=$1 AND account_status='active'",email)) fail(403,'INVALID','Нет доступа.');
    if(await count('mail',subject,3600000)>=5) fail(429,'MAIL_RATE_LIMITED','Лимит в пять писем в час исчерпан.');
    if(await count('mail-'+purpose,subject,60000)) fail(429,'RESEND_TOO_SOON','Повторите через минуту.');
    await add('mail',subject);
    await add('mail-'+purpose,subject);
    await query(`INSERT INTO email_challenges(email,purpose,code_hash,sent_at,expires_at)
      VALUES($1,$2,$3,$4,$5) ON CONFLICT(email,purpose) DO UPDATE SET
      code_hash=excluded.code_hash,sent_at=excluded.sent_at,expires_at=excluded.expires_at,attempts=0`,
      [email,purpose,hashCode(code),Date.now(),Date.now()+600000]);
  });
  try { await mailer.send(email,purpose,code); }
  catch {
    await query('DELETE FROM email_challenges WHERE email=$1 AND purpose=$2 AND code_hash=$3',[email,purpose,hashCode(code)]);
    fail(503,'DELIVERY','Письмо не отправлено. Повторите через минуту.');
  }
  return {message:localInbox?'Код в локальной почте Mailpit.':'Код отправлен на почту.'};
}
async function consume(email,purpose,code) {
  const c=await one('SELECT * FROM email_challenges WHERE email=$1 AND purpose=$2',email,purpose);
  if(!c || c.attempts>=5 || c.expires_at<=Date.now()) return false;
  if(typeof code!=='string'||!/^\d{6}$/.test(code)||hashCode(code)!==c.code_hash){
    await query('UPDATE email_challenges SET attempts=attempts+1 WHERE email=$1 AND purpose=$2',[email,purpose]);
    return false;
  }
  await query('DELETE FROM email_challenges WHERE email=$1 AND purpose=$2',[email,purpose]);
  return true;
}
export async function authenticate(req,full=true,includeProfile=false,renew=true) {
  const token=digest(/^Bearer (.+)$/i.exec(req.headers.authorization||'')?.[1]||'');
  const user=await one(`SELECT u.id,u.email,u.password_hash,s.expires_at,c.version,f.settings,
    ${includeProfile?'p.*':'p.completed'} FROM sessions s
    JOIN users u ON u.id=s.user_id JOIN admissions a ON a.email=u.email CROSS JOIN forum f
    LEFT JOIN profiles p ON p.user_id=u.id LEFT JOIN consents c ON c.user_id=u.id
    WHERE s.token_hash=$1 AND s.expires_at>$2 AND u.account_status='active' AND a.enabled AND NOT a.blocked`,token,Date.now());
  if(!user) fail(401,'SESSION_EXPIRED','Сеанс завершён. Войдите снова.');
  open(user.settings);
  if(full && (!user.completed || user.version!==String(user.settings.policyVersion)))
    fail(403,'PROFILE_REQUIRED','Примите условия и заполните профиль.');
  if(renew && Number(user.expires_at)<Date.now()+lifetime-30000) await query('UPDATE sessions SET expires_at=$1 WHERE token_hash=$2',[Date.now()+lifetime,token]);
  return {...user,token};
}
export async function bundle(user) {
  const profile=user.loadedProfile ? (user.user_id?user:null) : await one('SELECT * FROM profiles WHERE user_id=$1',user.id);
  const settings=user.settings||await forum();
  const consentRequired=user.settings?user.version!==String(settings.policyVersion):!await one('SELECT 1 FROM consents WHERE user_id=$1 AND version=$2',user.id,String(settings.policyVersion));
  const draft=!profile && (await one('SELECT data FROM drafts WHERE user_id=$1',user.id))?.data;
  return {id:user.id,email:user.email,emailVerified:true,hasPassword:!!user.password_hash,
    policy:settings.policy,retention:settings.retention,policyVersion:settings.policyVersion,consentRequired,
    profileSaved:!!profile?.completed,profileComplete:!!profile?.completed&&!consentRequired,profile:profile?{
      fullName:profile.full_name, organization:profile.organization,positionStatus:profile.position_status,
      category:profile.category,interests:JSON.parse(profile.interests_json),about:profile.about,phone:profile.phone,
      emailVisibility:profile.email_visibility,phoneVisibility:profile.phone_visibility,
      avatarBase64:profile.avatar_data?.toString('base64')||null,avatarMimeType:profile.avatar_mime_type
    }:draft||null};
}

export async function revoke(user,reason,actor) {
  await cancelFor(user.id,reason,actor);
  await query('DELETE FROM sessions WHERE user_id=$1',[user.id]);
  await query('DELETE FROM email_challenges WHERE email=$1',[user.email]);
  await query('DELETE FROM pending_registrations WHERE email=$1',[user.email]);
  await lock('chat-order');
  await query(`INSERT INTO chat_changes(message_id) SELECT id FROM chat_messages WHERE $1 IN(sender_id,recipient_id)
    ON CONFLICT(message_id) DO UPDATE SET revision=excluded.revision`,[user.id]);
}
export async function account(req,action,b,auth) {
  const email=auth?.email??normalizeEmail(b.email);
  validateEmail(email);
  if(['register','resend-code'].includes(action)) return issue(req,email,'verify');
  if(action==='delete-code') return issue(req,email,'delete');
  if(action==='reset/request') {
    setImmediate(()=>issue(req,email,'reset').catch(()=>{}));
    return {message:'Если адрес зарегистрирован, код восстановления отправлен.'};
  }
  if(action==='logout'||action==='logout-all'){
    if(action==='logout') await query('DELETE FROM sessions WHERE token_hash=$1',[auth.token]);
    else await query('DELETE FROM sessions WHERE user_id=$1',[auth.id]);
    return {message:'Сеанс завершён.'};
  }
  const reset=action==='reset/confirm', login=action==='login';
  if(reset||action==='password') validatePassword(b);
  await network(req,'login-ip');
  const result=await transaction(async()=>{
    await lock(email);
    const ok=await admitted(email,login);
    let user=ok && await one("SELECT * FROM users WHERE email=$1 AND account_status='active' FOR UPDATE",email);
    if(auth) {
      await authenticate(req,false);
      if(user?.id!==auth.id) fail(401,'SESSION_EXPIRED','Войдите снова.');
    }
    if(login) {
      if(!await verifyPassword(email,b.password,user)) return 'password';
    } else if(action==='verify-email'){
      if(!await consume(email,'verify',b.code)) return 'code';
      if(!user) user=await one(`INSERT INTO users VALUES($1,$2,'','',$3,'active',$3,$3) RETURNING *`,salt(),email,iso());
      await query('DELETE FROM pending_registrations WHERE email=$1',[email]);
    } else if(reset||action==='password'){
      if(reset||b.code) {
        if(!user||!await consume(email,'reset',b.code)) return 'code';
      } else if(user.password_hash&&!await verifyPassword(email,b.currentPassword,user)) return 'password';
      await setPassword(user,b.newPassword);
      await query('DELETE FROM sessions WHERE user_id=$1 AND token_hash<>$2',[user.id,auth?.token||'']);
      await query('DELETE FROM email_challenges WHERE email=$1',[email]);
      return {message:'Пароль изменён.',...(!reset&&{user:await bundle(user)})};
    } else if(action==='delete'){
      if(b.code) {
        if(!await consume(email,'delete',b.code)) return 'code';
      } else if(!await verifyPassword(email,b.password,user)) return 'password';
      await revoke(user,'Аккаунт удалён',user.id);
      for(const table of ['profiles','drafts','program_favorites','unavailable','consents']) await query('DELETE FROM '+table+' WHERE user_id=$1',[user.id]);
      await query('DELETE FROM blocks WHERE $1 IN(owner_id,peer_id)',[user.id]);
      await query(`UPDATE users SET email=$1,password_hash='',password_salt='',account_status='deleted',updated_at=$2 WHERE id=$3`,
        ['deleted+'+user.id+'@invalid.local',iso(),user.id]);
      return {message:'Аккаунт удалён.'};
    } else fail(404,'NOT_FOUND','Действие не найдено.');
    const token=randomBytes(32).toString('base64url');
    await query('INSERT INTO sessions VALUES($1,$2,$3,$4)',[digest(token),user.id,Date.now()+lifetime,iso()]);
    return {token,user:await bundle(user)};
  });
  // The attempt counters must commit even on invalid credentials.
  if(result==='password') fail(login?401:403,'INVALID_CREDENTIALS','Проверьте почту и пароль.');
  if(result==='code') fail(400,'INVALID_CODE','Код неверен или истёк. После пяти ошибок запросите новый.');
  return result;
}
