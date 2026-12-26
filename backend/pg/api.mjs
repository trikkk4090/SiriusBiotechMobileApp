import {startProgramClock,noticePage} from './program.mjs';
import {createServer} from 'node:http';
import {randomUUID} from 'node:crypto';
import {existsSync,writeFileSync} from 'node:fs';
import {pool,query,rows,one,transaction,listen} from './database.mjs';
import {migrate} from './migrate.mjs';
import {fail,send,sendError,iso,readJson,readProfile,check} from './http.mjs';
import {account,authenticate,bundle,localInbox} from './auth.mjs';
import {forum,change,availability,personal,list,expire,cancelFor} from './meetings.mjs';
import {routes} from './routes.mjs';
import {remoteContentAdminCode} from './content.mjs';
import {createRecommendations} from '../recommendations.mjs';
import {validateAvatar} from '../media.mjs';
import {mailer} from '../mail.mjs';
import {push} from './push.mjs';
import {wakePush} from '../push.mjs';
import {bindLedger} from './lifecycle.mjs';
import {accessOpen} from './access.mjs';
import {requireEncrypted} from '../storage.mjs';

const env=process.env;
if(env.NODE_ENV==='production') requireEncrypted('/app/data');
const source=env.SIRIUS_IMPORT_SQLITE;
if((await one("SELECT to_regclass('sirius_restore_pending') AS pending")).pending) throw Error('Offline restore incomplete');
if(env.NODE_ENV==='production' || env.SIRIUS_RUNTIME_ONLY==='true' || env.PGUSER==='sirius_runtime') {
  const role=await one(`SELECT current_user AS name, has_schema_privilege('public','CREATE') AS ddl,
    has_table_privilege('migrations','UPDATE') AS owner, details FROM migrations WHERE name='initial'`);
  if(role?.name!=='sirius_runtime' || role.ddl || role.owner || role.details.synthetic)
    throw Error('Expected a migrated database and restricted runtime login');
} else {
  await migrate({source:source&&existsSync(source)?source:undefined,requireExisting:env.SIRIUS_EXPECT_POSTGRES==='true'});
}
await bindLedger();
if(env.SIRIUS_PG_MARKER && !existsSync(env.SIRIUS_PG_MARKER))
  writeFileSync(env.SIRIUS_PG_MARKER,'PostgreSQL initialized\n',{flag:'wx',mode:0o600});
await expire();
startProgramClock();
const timer=setInterval(()=>expire().catch(()=>console.error('Meeting clock error')),1000).unref();
setInterval(()=>query('DELETE FROM rate_events WHERE at<$1',[Date.now()-3600000])
  .then(()=>query('DELETE FROM sessions WHERE expires_at<$1',[Date.now()]))
  .then(()=>query('DELETE FROM email_challenges WHERE expires_at<$1',[Date.now()]))
  .then(()=>query('DELETE FROM mail_pending WHERE reserved_at<$1',[Date.now()-60000]))
  .then(()=>query("DELETE FROM push_events WHERE created_at<=now()-interval '24 hours'"))
  .catch(()=>console.error('Cleanup error')),900000).unref();

let revision=randomUUID(),cache,profiles=[];
const waiters=new Set(), personalRevision=new Map();
const current=id=>personalRevision.get(id)??revision;
function changed(table) {
  if(table?.startsWith('push:'))return wakePush(table.slice(5));
  if(table?.startsWith('pair:')){
    const [,a,b]=table.split(':');
    personalRevision.set(a,randomUUID());
    personalRevision.set(b,randomUUID());
    for(const finish of waiters) if(finish.user===a||finish.user===b)finish();
    return;
  }
  if(!table || ['users','profiles','forum'].includes(table)) {
    scheduleCatalog();
  }
  personalRevision.clear();
  revision=randomUUID();
  for(const finish of waiters) finish();
}
const rec=createRecommendations(null,()=>changed('model'),()=>profiles);
let refreshTimer;
const stop=listen(changed);
// Eagerly rebuild after a commit, even when no one has the directory open.
// Readers can wait for the snapshot but never start a model job.
function scheduleCatalog(delay=40) {
  if(refreshTimer)return;
  cache=new Promise(resolve=>{
    refreshTimer=setTimeout(()=>{
      refreshTimer=null;
      resolve(loadCatalog());
    },delay);
  });
  cache.catch(()=>{
    console.error('Directory refresh failed. Retrying.');
    scheduleCatalog(1000);
  });
}
function loadCatalog(){
    const request=rows(`SELECT user_id,category,interests_json,about,full_name,organization,position_status,updated_at,
      avatar_data IS NOT NULL AS has_avatar FROM active_profiles ORDER BY full_name,user_id`)
      .then(data=>{
        if(cache!==request) return catalog();
        profiles=data;
        rec.refresh();
        const encoded=data.map(p=>JSON.stringify(({id:p.user_id,fullName:p.full_name,organization:p.organization,category:p.category,
          positionStatus:p.position_status,about:p.about,updatedAt:p.updated_at,hasAvatar:p.has_avatar,interests:JSON.parse(p.interests_json)})));
        const offsets=new Map();
        let position=0;
        for(let i=0;i<data.length;i++){
          const end=position+Buffer.byteLength(encoded[i]);
          offsets.set(data[i].user_id,[position,end]);
          position=end+1;
        }
        return {buffer:Buffer.from(encoded.join(',')),offsets,length:data.length};
      });
    cache=request;
    return request;
}
function catalog(){return cache;}
loadCatalog();
await catalog();
async function directory(req,res,url,id) {
  const since=url.searchParams.get('since');
  if(since===current(id)){
    await new Promise(resolve=>{
      const t=setTimeout(finish,15000);
      function finish(){clearTimeout(t);waiters.delete(finish);res.off('close',finish);resolve();}
      res.once('close',finish);
      finish.user=id;
      waiters.add(finish);
    });
    if(res.destroyed)return;
    await authenticate(req);
    if(since===current(id))return send(res,200,{unchanged:true,revision:current(id)});
  }
  const stamp=current(id), data=await catalog();
  const excluded=await rows(`SELECT CASE WHEN requester_id=$1 THEN recipient_id ELSE requester_id END peer FROM meetings
    WHERE $1 IN(requester_id,recipient_id) AND status IN ('pending','confirmed') AND starts_at>$2
    UNION SELECT CASE WHEN owner_id=$1 THEN peer_id ELSE owner_id END FROM blocks WHERE $1 IN(owner_id,peer_id)`,id,iso());
  const ranked=rec.forUser(id,new Set(excluded.map(r=>r.peer)));
  if(url.pathname.endsWith('recommendations'))return send(res,200,ranked);
  // Share the encoded directory across readers without including the caller.
  const range=data.offsets.get(id);
  res.writeHead(200,{'Content-Type':'application/json; charset=utf-8','Cache-Control':'no-store'});
  res.write(JSON.stringify({revision:stamp,total:data.length,...ranked}).slice(0,-1)+',"participants":[');
  if(!range)res.write(data.buffer);
  else {
    const [start,end]=range;
    if(start)res.write(data.buffer.subarray(0,start-1));
    if(end<data.buffer.length)res.write(data.buffer.subarray(end+(start?0:1)));
  }
  res.end(']}');
}

async function profile(req,auth,draft) {
  const b=await readJson(req,768*1024);
  const p=draft?null:readProfile(b);
  if(p?.avatarData)await validateAvatar(p.avatarData,fail);
  return transaction(async()=>{
    const settings=await forum(true);
    await one('SELECT id FROM users WHERE id=$1 FOR UPDATE',auth.id);
    const u=await authenticate(req,false);
    if(draft) {
      check(!u.completed,'Профиль уже заполнен.');
      const data={};
      for(const k of ['fullName','organization','positionStatus','category','about','phone']) data[k]=String(b[k]||'').slice(0,2000);
      data.interests=Array.isArray(b.interests)?b.interests.slice(0,30).map(v=>String(v).slice(0,100)):[];
      await query('INSERT INTO drafts VALUES($1,$2) ON CONFLICT(user_id) DO UPDATE SET data=excluded.data',[u.id,data]);
    } else {
      if(u.version!==String(settings.policyVersion)) {
        check(b.acceptedVersion===settings.policyVersion,'Ознакомьтесь с текущими условиями и подтвердите согласие.');
        await query(`INSERT INTO consents(user_id,version) VALUES($1,$2) ON CONFLICT(user_id)
          DO UPDATE SET version=excluded.version,accepted_at=now()`,[u.id,String(settings.policyVersion)]);
      }
      try {
        await query(`INSERT INTO profiles(user_id,full_name,organization,position_status,category,interests_json,about,phone,phone_normalized,avatar_data,avatar_mime_type,updated_at,completed)
          VALUES($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,1) ON CONFLICT(user_id) DO UPDATE SET full_name=excluded.full_name,
          organization=excluded.organization,position_status=excluded.position_status,category=excluded.category,interests_json=excluded.interests_json,
          about=excluded.about,phone=excluded.phone,phone_normalized=excluded.phone_normalized,updated_at=excluded.updated_at,completed=1,
          avatar_data=CASE WHEN $13 THEN excluded.avatar_data ELSE profiles.avatar_data END,
          avatar_mime_type=CASE WHEN $13 THEN excluded.avatar_mime_type ELSE profiles.avatar_mime_type END`,
          [u.id,p.fullName,p.organization,p.positionStatus,p.category,JSON.stringify(p.interests),p.about,p.phone,p.phoneNormalized,p.avatarData,p.avatarMimeType,iso(),p.avatarSpecified]);
      } catch(e){if(e.code==='23505')fail(409,'PHONE_TAKEN','Этот номер уже используется.');throw e;}
      await query('DELETE FROM drafts WHERE user_id=$1',[u.id]);
    }
    return {user:await bundle({id:u.id,email:u.email,password_hash:u.password_hash})};
  });
}

async function handle(req,res){
  const url=new URL(req.url,'http://localhost');
  const path=url.pathname.replace(/\/$/,'');
  const method=req.method, post=method==='POST',get=method==='GET';
  const ok=data=>send(res,200,data);
  if(get&&path==='/health'){
    const settings=await forum();
    return ok({ok:true,service:'sirius-api',database:'postgresql',time:iso(),model:rec.status(),
      accessOpen:accessOpen(settings),openRegistration:settings.openRegistration===true,
      smtpConfigured:mailer.provider==='smtp'&&mailer.configured,mailConfigured:mailer.configured,
      mail:localInbox?'mailpit':mailer.provider,content:remoteContentAdminCode?'panel':'local'});
  }
  if(!path.startsWith('/api/v1/'))fail(404,'NOT_FOUND','Маршрут не найден.');
  const login=/^\/api\/v1\/auth\/(login|register|verify-email|resend-code|reset\/request|reset\/confirm)$/.exec(path);
  if(post&&login) return ok(await account(req,login[1],await readJson(req,4096)));
  const manage=/^\/api\/v1\/(?:auth\/(logout|logout-all)|users\/me\/(delete|delete-code|password))$/.exec(path);
  if(post&&manage) return ok(await account(req,manage[1]||manage[2],await readJson(req,4096),await authenticate(req,false)));
  if(get&&path==='/api/v1/users/me')return ok({user:await bundle({...await authenticate(req,false,true),loadedProfile:true})});
  if(method==='PUT'&&['/api/v1/users/me/profile','/api/v1/users/me/draft'].includes(path))
    return ok(await profile(req,await authenticate(req,false),path.endsWith('/draft')));
  if(get&&path==='/api/v1/push')return push(req,res,url);
  const auth=await authenticate(req);
  const {id}=auth;
  if(get&&['/api/v1/participants','/api/v1/recommendations'].includes(path))return directory(req,res,url,id);
  const block=/^\/api\/v1\/participants\/([a-f0-9]{32})\/block$/.exec(path);
  if(block&&['PUT','DELETE'].includes(method)){
    const peer=block[1];
    check(peer!==id,'Выберите другого участника.');
    await transaction(async()=>{
      check((await rows("SELECT id FROM users WHERE id=ANY($1) ORDER BY id FOR UPDATE",[id,peer])).length===2,'Участник недоступен.');
      if(method==='PUT'){
        await query('INSERT INTO blocks VALUES($1,$2) ON CONFLICT DO NOTHING',[id,peer]);
        await cancelFor(id,'Участник недоступен',id,peer);
      } else await query('DELETE FROM blocks WHERE owner_id=$1 AND peer_id=$2',[id,peer]);
    });
    return ok({blocked:method==='PUT'});
  }
  if(path==='/api/v1/meetings/availability'&&get)return ok(await availability(id,url.searchParams.get('peerId'),url.searchParams.get('editing'),auth.settings));
  if(path==='/api/v1/meetings/personal'&&(get||method==='PUT'))return ok(await personal(id,get?null:await readJson(req)));
  if(path==='/api/v1/meetings'&&get)return ok({meetings:await list(id)});
  const action=/^\/api\/v1\/meetings\/(\d+)\/(accept|decline|withdraw|cancel|counter)$/.exec(path);
  if(post&&(action||path==='/api/v1/meetings')){
    const body=await readJson(req,8192);
    const result=await change(id,action?Number(action[1]):null,action?action[2]:'create',body,auth.token);
    return send(res,result.created?201:200,result);
  }
  if(path==='/api/v1/notices'&&get){
    return ok(await noticePage(id,url.searchParams.get('count')==='1'));
  }
  if(path==='/api/v1/notices'&&method==='PUT'){
    const b=await readJson(req);
    check(Number.isInteger(b.through),'Укажите уведомление.');
    await query('UPDATE notices SET seen=true WHERE user_id=$1 AND id<=$2',[id,b.through]);
    return ok({ok:true});
  }
  return routes(req,res,url,path,auth,async()=>{ await catalog(); return profiles; });
}
const api=createServer((req,res)=>handle(req,res).catch(e=>sendError(res,e)));
api.keepAliveTimeout=30000;
api.listen(Number(env.PORT||8080),env.HOST||'127.0.0.1',()=>{
  console.log('PostgreSQL API ready');
  process.send?.({port:api.address().port});
});
process.once('SIGTERM',async()=>{
  clearInterval(timer);clearTimeout(refreshTimer);api.close();rec.close();await stop();await pool.end();process.exit();
});
