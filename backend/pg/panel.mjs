import {createServer} from 'node:http';
import {randomBytes,randomUUID} from 'node:crypto';
import {readFileSync} from 'node:fs';
import {statement,query,one,rows,transaction,lock} from './database.mjs';
import {check,fail,readBody,readJson,send,sendError,digest,iso as nowIso,normalizeEmail,validateEmail} from './http.mjs';
import {network,revoke} from './auth.mjs';
import {forum,schedule,change,expire} from './meetings.mjs';
import {remoteContentAdminCode,listLocalContent} from './content.mjs';
import {runPython} from '../python.mjs';

const sessions=new Map(), operators=new Map();
function register(id,role,hash) {
  if(!/^[a-zA-Z0-9._-]{1,80}$/.test(id)||!['editor','reader'].includes(role)||!/^[a-f0-9]{64}$/.test(hash)||operators.has(hash))throw Error('Invalid operator');
  operators.set(hash,{id,role});
}
const config=process.env.SIRIUS_CONTENT_OPERATORS_FILE;
if(config)for(const [id,o] of Object.entries(JSON.parse(readFileSync(config,'utf8'))))register(id,o.role,o.sha256);
else if(process.env.SIRIUS_LOCAL_CONTENT_TOKEN)register('local','editor',digest(process.env.SIRIUS_LOCAL_CONTENT_TOKEN));
if(!operators.size)throw Error('Missing operator');
const audit=(actor,action,type,id)=>query('INSERT INTO admin_audit_log(actor_id,action,object_type,object_id,created_at) VALUES($1,$2,$3,$4,$5)',[actor.id,action,type,id,nowIso()]);
async function access(actor,b) {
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
  if(user&&status!=='active')await revoke(user,'Доступ участника закрыт','admin:'+actor.id);
  if(status!=='active')await query('DELETE FROM email_challenges WHERE email=$1',[email]);
  await audit(actor,b.action,'admission',digest(email));
  return {ok:true};
}
async function importFile(req,actor) {
  const data=await readBody(req,2_000_000);
  const values=await new Promise((resolve,reject)=>{
    const p=runPython('pg/import.py');
    const t=setTimeout(()=>p.kill(),7000);
    let result='';
    p.stdout.setEncoding('utf8').on('data',part=>result+=part);
    p.stderr.resume();
    p.stdin.on('error',()=>{});
    p.once('error',reject);
    p.once('close',code=>{clearTimeout(t);resolve(code===0?JSON.parse(result):null);});
    p.stdin.end(data);
  });
  check(values?.length,'Нужен CSV или XLSX с адресами в первом столбце.');
  const errors=[],duplicates=[],valid=new Map();
  values.forEach(([i,value])=>{
    const email=normalizeEmail(value);
    if(i===1&&['email','почта','e-mail'].includes(email))return;
    try{validateEmail(email);}catch{errors.push(i);return;}
    if(valid.has(email))duplicates.push(i);else valid.set(email,i);
  });
  return transaction(async()=>{
    const inserted=await rows('INSERT INTO admissions(email) SELECT unnest($1::text[]) ON CONFLICT DO NOTHING RETURNING email',[...valid.keys()].sort());
    const added=new Set(inserted.map(x=>x.email));
    for(const [email,i] of valid)if(added.has(email))await audit(actor,'import','admission',digest(email));else duplicates.push(i);
    return {added:added.size,errors,duplicates};
  });
}
async function settings(actor,b) {
  const prev=(await one('SELECT settings FROM forum WHERE id=1 FOR UPDATE')).settings;
  const next=Object.fromEntries(Object.keys(prev).map(k=>[k,b[k]??prev[k]]));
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
  next.policyVersion=prev.policyVersion+Number(['policy','retention','draft'].some(k=>prev[k]!==next[k]));
  const slots=new Map(schedule(next).map(s=>[s.startsAt,s.tables]));
  const busy=await rows("SELECT id,starts_at,table_id FROM meetings WHERE status IN ('pending','confirmed') AND starts_at>$1 FOR UPDATE",nowIso());
  const affected=busy.filter(m=>!slots.get(m.starts_at)?.includes(m.table_id)).map(m=>m.id);
  if(affected.length)fail(409,'BUSY','Сначала отмените затронутые встречи и заявки с причиной. Номера '+affected.join(', '));
  await query('UPDATE forum SET settings=$1',[next]);
  await audit(actor,'settings','forum','1');
  return next;
}

async function handler(req,res){
  const path=new URL(req.url,'http://localhost').pathname;
  const post=req.method==='POST',get=req.method==='GET';
  const ok=x=>send(res,200,x);
  res.setHeader('Cache-Control','no-store');
  res.setHeader('Content-Security-Policy',"default-src 'self'; frame-ancestors 'none'; style-src 'self' 'unsafe-inline'; base-uri 'none'");
  if(get&&['/','/panel.js'].includes(path)){
    res.setHeader('Content-Type',path==='/'?'text/html; charset=utf-8':'text/javascript; charset=utf-8');
    return res.end(readFileSync(new URL(path==='/'?'index.html':'panel.js',import.meta.url)));
  }
  if(post&&path==='/admin/api/login'){
    await network(req,'admin-ip');
    const b=await readJson(req);
    const actor=operators.get(digest(String(b.key||'')));
    if(!actor)fail(401,'INVALID','Неверный ключ.');
    const token=randomBytes(32).toString('hex');
    for(const [k,v] of sessions)if(v.expires<=Date.now())sessions.delete(k);
    sessions.set(digest(token),{actor,expires:Date.now()+1800000});
    return ok({token,local:!remoteContentAdminCode});
  }
  const key=digest(/^Bearer (.+)$/.exec(req.headers.authorization||'')?.[1]||'');
  const s=sessions.get(key);
  if(!s||s.expires<=Date.now())fail(401,'LOGIN','Войдите заново.');
  s.expires=Date.now()+1800000;
  if(post&&path==='/admin/api/logout'){sessions.delete(key);return ok({ok:true});}
  const {actor}=s;
  if(!get&&actor.role!=='editor')fail(403,'DENIED','Нет прав на изменение.');
  if(path==='/admin/api/import'&&post)return ok(await importFile(req,actor));
  if(path==='/admin/api/participants'&&get)return ok(await rows(`SELECT a.*,u.id,p.full_name,p.completed
    FROM admissions a LEFT JOIN users u ON u.email=a.email LEFT JOIN profiles p ON p.user_id=u.id ORDER BY email`));
  if(path==='/admin/api/meetings'&&get){
    await expire();
    return ok(await rows(`SELECT m.id,m.version,m.starts_at,m.table_id,m.status,m.topic,m.reason,m.changed_at,
      coalesce(a.full_name,'Удалённый пользователь') AS person_a,coalesce(b.full_name,'Удалённый пользователь') AS person_b
      FROM meetings m LEFT JOIN profiles a ON a.user_id=m.requester_id LEFT JOIN profiles b ON b.user_id=m.recipient_id
      ORDER BY m.starts_at DESC,m.id DESC`));
  }
  if(path==='/admin/api/forum'&&get)return ok(await forum());
  const content=/^\/admin\/api\/(posts|sessions)(?:\/([\w-]{1,128}))?$/.exec(path);
  if(content&&!remoteContentAdminCode)return handleLocalContent(req,res,content[1],content[2],actor);
  if(post){
    const b=await readJson(req);
    if(path==='/admin/api/participants')return ok(await transaction(()=>access(actor,b)));
    if(path==='/admin/api/forum')return ok(await transaction(()=>settings(actor,b)));
    if(path==='/admin/api/cancel')return ok(await transaction(async()=>{
      const result=await change(null,b.id,'cancel',b,actor.id);
      await audit(actor,'cancel','meeting',String(b.id));
      return result;
    }));
  }
  fail(404,'NOT_FOUND','Страница не найдена.');
}
export function startPanel(){
  return createServer((req,res)=>handler(req,res).catch(e=>sendError(res,e)))
    .listen(Number(process.env.SIRIUS_LOCAL_CONTENT_PORT||8081),process.env.SIRIUS_LOCAL_CONTENT_HOST||'127.0.0.1');
}
async function handleLocalContent(req, res, kind, id, actor) {
  const method = req.method;
  if (method !== 'GET' && actor.role !== 'editor') fail(403, 'ADMIN_FORBIDDEN', 'Недостаточно прав.');
  if (method === 'GET' && !id) return send(res, 200, await listLocalContent(kind));
  if (!(id ? ['GET', 'PUT', 'PATCH', 'DELETE'] : ['POST']).includes(method)) {
    res.setHeader('Allow', id ? 'GET, PUT, PATCH, DELETE' : 'GET, POST');
    fail(405, 'METHOD_NOT_ALLOWED', 'Метод недоступен для этого маршрута.');
  }

  let body;
  if (['POST', 'PUT', 'PATCH'].includes(method)) {
    body = await readJson(req);
    if (!body || typeof body !== 'object' || Array.isArray(body)) {
      fail(400, 'INVALID_CONTENT', 'Ожидается JSON-объект.');
    }
    if (Object.hasOwn(body, 'id')) {
      const validId = typeof body.id === 'string' || Number.isSafeInteger(body.id);
      if (!validId || !/^[A-Za-z0-9_-]{1,128}$/.test(String(body.id)) || (id && id !== String(body.id))) {
        fail(400, 'INVALID_CONTENT_ID', 'Недопустимый идентификатор записи.');
      }
    }
  }

  const recordId = id ?? String(body.id ?? randomUUID());
  const selectRecord = statement('SELECT payload_json FROM local_content WHERE kind=$1 AND id=$2');
  if (method === 'GET') {
    const existing = await selectRecord.get(kind, recordId);
    if (!existing) fail(404, 'CONTENT_NOT_FOUND', 'Запись не найдена.');
    return send(res, 200, JSON.parse(existing.payload_json));
  }

  let record;
  const now = nowIso();
  await transaction(async()=>{
    await lock(kind+recordId);
    const existing = await selectRecord.get(kind, recordId);
    if (method === 'POST' && existing) fail(409, 'CONTENT_EXISTS', 'Запись с таким идентификатором уже существует.');
    if (method !== 'POST' && !existing) fail(404, 'CONTENT_NOT_FOUND', 'Запись не найдена.');
    if (method === 'DELETE') {
      await statement('DELETE FROM local_content WHERE kind=$1 AND id=$2').run(kind, recordId);
    } else {
      const previous = existing && JSON.parse(existing.payload_json);
      record = { ...(method === 'PATCH' ? previous : {}), ...body, id: previous?.id ?? body.id ?? recordId };
      if (typeof record.title !== 'string' || !record.title.trim()) {
        fail(400, 'INVALID_CONTENT', 'Укажите заголовок записи.');
      }
      await statement(`INSERT INTO local_content(kind,id,payload_json,updated_at) VALUES($1,$2,$3,$4)
        ON CONFLICT(kind,id) DO UPDATE SET payload_json=excluded.payload_json,updated_at=excluded.updated_at`)
        .run(kind, recordId, JSON.stringify(record), now);
    }
    await statement('INSERT INTO admin_audit_log(actor_id,action,object_type,object_id,created_at) VALUES($1,$2,$3,$4,$5)')
      .run(actor.id, method, kind, recordId, now);
  });
  if (method === 'DELETE') return res.writeHead(204, { 'Cache-Control': 'no-store' }).end();
  if (method === 'POST') res.setHeader('Location', `/admin/api/${kind}/${recordId}`);
  return send(res, method === 'POST' ? 201 : 200, record);
}
