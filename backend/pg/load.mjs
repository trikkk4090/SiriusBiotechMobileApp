// Local synthetic fixture only. Each run owns a private schema and a short-lived API.
import {fork} from 'node:child_process';
import {once} from 'node:events';
import {randomUUID} from 'node:crypto';
import {setTimeout as wait} from 'node:timers/promises';
import {request,Agent} from 'node:http';
import {digest} from './http.mjs';

const env=process.env;
if(env.PGDATABASE!=='sirius_test'||env.PGHOST!=='127.0.0.1'||env.NODE_ENV!=='test')throw Error('Requires loopback sirius_test');
const schema='bench_'+randomUUID().replaceAll('-','');
env.PGOPTIONS='-c search_path='+schema;
const {query,pool}=await import('./database.mjs');
const {migrate}=await import('./migrate.mjs');
const n=3000;
const tokens=Array.from({length:n},()=>randomUUID());
const id=i=>(i+1).toString(16).padStart(32,'0');
const agents=tokens.map(()=>new Agent({keepAlive:true,maxSockets:1}));
const stats={};
let child,port,errors=0;
async function hit(i,path,group,body) {
  const start=performance.now();
  await new Promise(resolve=>{
    const req=request({hostname:'127.0.0.1',port,agent:agents[i],method:body?'POST':'GET',path:'/api/v1/'+path,
      headers:{Authorization:'Bearer '+tokens[i],'Content-Type':'application/json'}},res=>{
      res.resume();
      res.on('end',()=>{
        if(res.statusCode>=300){if(errors++<4)console.error(group,res.statusCode);}
        else (stats[group]??=[]).push(performance.now()-start);
        resolve();
      });
    });
    req.setTimeout(20000,()=>req.destroy());
    req.on('error',e=>{if(errors++<4)console.error(e.code);resolve();});
    req.end(body?JSON.stringify(body):undefined);
  });
}
try {
  await query('CREATE SCHEMA '+schema);
  await migrate();
  await query(`INSERT INTO users SELECT lpad(to_hex(i),32,'0'),i||'@example.test','','',now()::text,'active',now()::text,now()::text FROM generate_series(1,3000)i;
    INSERT INTO admissions(email) SELECT email FROM users;
    INSERT INTO profiles(user_id,full_name,category,completed,updated_at) SELECT id,'Участник '||email,'Студент',1,now()::text FROM users;
    INSERT INTO consents(user_id,version) SELECT id,'1' FROM users;`);
  await query(`INSERT INTO sessions SELECT x,lpad(to_hex(i::int),32,'0'),$2,now()::text FROM unnest($1::text[]) WITH ORDINALITY AS t(x,i)`,
    [tokens.map(digest),Date.now()+2592000000]);
  await query('ANALYZE users; ANALYZE profiles; ANALYZE admissions; ANALYZE consents; ANALYZE sessions');
  child=fork(new URL('api.mjs',import.meta.url),[],{env:{...env,PORT:'0',HOST:'127.0.0.1',SIRIUS_LOCAL_CONTENT_PORT:'0',SIRIUS_AI:'false',
    SIRIUS_IMPORT_SQLITE:'',CHALLENGE_PEPPER:randomUUID(),SIRIUS_LOCAL_CONTENT_TOKEN:randomUUID()}});
  ({port}=await Promise.race([once(child,'message').then(([x])=>x),once(child,'exit').then(()=>{throw Error('startup');})]));
  const slots=(await fetch('http://127.0.0.1:'+port+'/api/v1/meetings/availability?peerId='+id(1),{headers:{Authorization:'Bearer '+tokens[0]}}).then(r=>r.json())).slots;
  console.log('Ramp 3000 sessions over 12 seconds, followed by two mixed rounds at 300 requests/s');
  await Promise.all(tokens.map(async(_,i)=>{await wait(i*4);await hit(i,'users/me','warmup');}));
  const start=performance.now();
  for(let round=0;round<2;round++)await Promise.all(tokens.map(async(_,i)=>{
    await wait(Math.floor(i*10/3));
    if(i%20===0){
      const k=round*150+i/20,s=slots[Math.floor(k/20)];
      return hit(i,'meetings','create',{peerId:id(i+1+round),clientId:randomUUID(),topic:'Форум',startsAt:s.startsAt,tableId:s.tables[k%20]});
    }
    if(i%20===1)return hit(i,'participants?live=1','directory');
    if(i%5===2)return hit(i,'meetings/availability?peerId='+id(i-1),'availability');
    if(i%5===3)return hit(i,'chats/changes','chat');
    if(i%5===4)return hit(i,'meetings','schedule');
    return hit(i,'users/me','profile');
  }));
  console.log('Mixed requests/s',Math.round(6000000/(performance.now()-start)));
  for(const [k,v] of Object.entries(stats)){
    v.sort((a,b)=>a-b);
    console.log(k,v.length,'p50 ms',Math.round(v[Math.floor(v.length/2)]),'p95 ms',Math.round(v[Math.ceil(.95*v.length)-1]));
  }
  console.log('errors',errors);
  if(errors)process.exitCode=1;
}finally{
  agents.forEach(a=>a.destroy());
  if(child&&child.exitCode===null){const done=once(child,'exit');child.kill();await done;}
  await query('DROP SCHEMA '+schema+' CASCADE');
  await pool.end();
}
