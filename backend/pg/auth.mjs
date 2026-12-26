import {randomBytes, randomInt, timingSafeEqual, scrypt} from 'node:crypto';
import {promisify} from 'node:util';
import {mailer as externalMail} from '../mail.mjs';
import {query,one,transaction,lock} from './database.mjs';
import {iso,fail,digest,normalizeEmail,validateEmail,check} from './http.mjs';
import {forum} from './meetings.mjs';
import {revoke} from './forum.mjs';
import {requireOpen} from './access.mjs';
import {eraseUser,remember} from './lifecycle.mjs';

import {localInbox,clientAddress} from './policy.mjs';
export {localInbox};
if (!localInbox && process.env.NODE_ENV !== 'test' && !externalMail.configured && externalMail.provider !== 'disabled') throw Error('External mail required');
const mailer=localInbox?(await import('../demo/stand.mjs')).demoMailer(false):externalMail;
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
  const normalized=b.newPassword.normalize('NFKC').trim().toLowerCase();
  check(normalized.length>=12 && !/^(?:1234567890|0123456789|123456|qwerty|password|пароль|admin|qwertyuiop|letmein|iloveyou)[\d!@#$%._-]*$/u.test(normalized)
    && !/^(.{1,6})\1+$/u.test(normalized), 'Выберите менее распространённый пароль.');
}
const count=async(k,s,ms)=>Number((await one('SELECT count(*) n FROM rate_events WHERE kind=$1 AND subject=$2 AND at>$3',k,s,Date.now()-ms)).n);
const add=(k,s)=>query('INSERT INTO rate_events(kind,subject,at) VALUES($1,$2,$3)',[k,s,Date.now()]);
export async function network(req,k) {
  const ip=digest(clientAddress(req));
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
async function admitted(email,{quiet=false,registration=false}={}) {
  const settings=await forum(true);
  requireOpen(settings);
  const admission=await one('SELECT enabled,blocked FROM admissions WHERE email=$1',email);
  if(admission?.enabled && !admission.blocked) return true;
  // A missing address may request and verify a code. Never reopen a revoked
  // admission or use public registration to recover an existing account.
  if(!admission && registration && (localInbox || settings.openRegistration===true) &&
      !await one('SELECT 1 FROM users WHERE email=$1',email)) return true;
  if(!quiet) fail(403,'NOT_ADMITTED','Нет допуска. Обратитесь к организатору. '+settings.contact);
  return false;
}
async function issue(req,email,purpose) {
  await network(req,'mail-ip');
  const subject=digest(email), code=String(randomInt(100000,1000000)), attempt=salt();
  await transaction(async()=>{
    await lock(email);
    await admitted(email,{registration:purpose==='verify'});
    if(purpose!=='verify'&&!await one("SELECT 1 FROM users WHERE email=$1 AND account_status='active'",email)) fail(403,'INVALID','Нет доступа.');
    if(await count('mail',subject,3600000)>=5) fail(429,'MAIL_RATE_LIMITED','Лимит в пять писем в час исчерпан.');
    if(await count('mail-'+purpose,subject,60000)) fail(429,'RESEND_TOO_SOON','Повторите через минуту.');
    await add('mail',subject);
    const reserved=await one(`INSERT INTO mail_pending(email,purpose,attempt,reserved_at)
      VALUES($1,$2,$3,$4) ON CONFLICT(email,purpose) DO UPDATE SET
      attempt=excluded.attempt,reserved_at=excluded.reserved_at
      WHERE mail_pending.reserved_at <= $4::bigint-60000 RETURNING attempt`,
      email,purpose,attempt,Date.now());
    if(!reserved) fail(429,'RESEND_TOO_SOON','Дождитесь отправки письма.');
  });
  // Delivery runs outside the transaction. A failed send must not replace a valid code.
  let sent=true;
  try { await mailer.send(email,purpose,code); } catch { sent=false; }
  const accepted=await transaction(async()=>{
    await lock(email);
    const pending=await one('DELETE FROM mail_pending WHERE email=$1 AND purpose=$2 AND attempt=$3 RETURNING reserved_at',
      email,purpose,attempt);
    if(!pending) return false;
    if(!sent) {
      await add('mail-failed',subject);
      return false;
    }
    await admitted(email,{registration:purpose==='verify'});
    await add('mail-'+purpose,subject);
    await query(`INSERT INTO email_challenges(email,purpose,code_hash,sent_at,expires_at)
      VALUES($1,$2,$3,$4,$5) ON CONFLICT(email,purpose) DO UPDATE SET
      code_hash=excluded.code_hash,sent_at=excluded.sent_at,expires_at=excluded.expires_at,attempts=0`,
      [email,purpose,hashCode(code),Date.now(),Date.now()+600000]);
    return true;
  });
  if(!accepted) fail(503,'DELIVERY','Новое письмо не отправлено. Если прежний код ещё действует, используйте его.');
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
  await query('DELETE FROM mail_pending WHERE email=$1 AND purpose=$2',[email,purpose]);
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
  requireOpen(user.settings);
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

export async function account(req,action,b,auth) {
  if (externalMail.provider === 'disabled' && (['register','resend-code','verify-email','delete-code','reset/request','reset/confirm'].includes(action)
      || (b.code && ['password','delete'].includes(action)))) {
    fail(503,'MAIL_DISABLED','Отправка писем временно отключена. Используйте пароль существующего аккаунта.');
  }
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
    const ok=await admitted(email,{quiet:login,registration:action==='verify-email'});
    let user=ok && await one("SELECT * FROM users WHERE email=$1 AND account_status='active' FOR UPDATE",email);
    if(auth) {
      await authenticate(req,false);
      if(user?.id!==auth.id) fail(401,'SESSION_EXPIRED','Войдите снова.');
    }
    if(login) {
      if(!await verifyPassword(email,b.password,user)) return 'password';
    } else if(action==='verify-email'){
      if(!await consume(email,'verify',b.code)) return 'code';
      if(!user) {
        // Only a valid, single-use code can create an admission. Commit both
        // records together under the same address lock as admission changes.
        await query('INSERT INTO admissions(email) VALUES($1) ON CONFLICT DO NOTHING',[email]);
        await admitted(email);
        user=await one(`INSERT INTO users VALUES($1,$2,'','',$3,'active',$3,$3) RETURNING *`,salt(),email,iso());
      }
      await query('DELETE FROM pending_registrations WHERE email=$1',[email]);
    } else if(reset||action==='password'){
      if(reset||b.code) {
        if(!user||!await consume(email,'reset',b.code)) return 'code';
      } else if(user.password_hash&&!await verifyPassword(email,b.currentPassword,user)) return 'password';
      await setPassword(user,b.newPassword);
      await query('DELETE FROM sessions WHERE user_id=$1 AND token_hash<>$2',[user.id,auth?.token||'']);
      await query('DELETE FROM email_challenges WHERE email=$1',[email]);
      await query('DELETE FROM mail_pending WHERE email=$1',[email]);
      return {message:'Пароль изменён.',...(!reset&&{user:await bundle(user)})};
    } else if(action==='delete'){
      if(b.code) {
        if(!await consume(email,'delete',b.code)) return 'code';
      } else if(!await verifyPassword(email,b.password,user)) return 'password';
      await revoke(user,'Аккаунт удалён',user.id);
      await eraseUser(user.id);
      remember({type:'user',id:user.id});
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
