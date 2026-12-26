import { spawn } from 'node:child_process';
import { createCipheriv, createDecipheriv, randomBytes, randomUUID } from 'node:crypto';
import { createReadStream, createWriteStream, appendFileSync, readFileSync, lstatSync,
  realpathSync, linkSync, openSync, closeSync, readSync, unlinkSync, readdirSync, existsSync } from 'node:fs';
import { join, basename } from 'node:path';
import { pipeline } from 'node:stream/promises';
import { setTimeout as sleep } from 'node:timers/promises';
import { pathToFileURL } from 'node:url';
import { one, pool, query, transaction } from './database.mjs';
import { ledger, replay } from './lifecycle.mjs';
import { requireEncrypted } from '../storage.mjs';

const env=process.env;
const day=86400000;
const keep=Number(env.SIRIUS_BACKUP_DAYS || 7);
const dir=env.SIRIUS_BACKUP_DIR;
const keyFile=env.SIRIUS_BACKUP_KEY_FILE;
const test=env.NODE_ENV==='test' && env.PGHOST==='127.0.0.1' && /^sirius_test_[a-f0-9]{16}$/.test(env.PGDATABASE);
process.umask(0o077);

function config() {
  if (!test && env.NODE_ENV!=='production') throw Error('Refusing unprotected backup');
  if (!Number.isSafeInteger(keep) || keep<1 || !dir || !keyFile) throw Error('Invalid backup configuration');
  if (!test) requireEncrypted(dir);
  if (!lstatSync(dir).isDirectory() || !lstatSync(keyFile).isFile() ||
      realpathSync(keyFile).startsWith(realpathSync(dir)+'/') || (lstatSync(keyFile).mode & 0o077)) {
    throw Error('Private backup key must be outside the archive directory');
  }
  const key=readFileSync(keyFile,'utf8').trim();
  const log=ledger();
  if(!/^[a-f0-9]{64}$/i.test(key) || !log) throw Error('Missing backup key or deletion ledger');
  return {key:Buffer.from(key,'hex'),...log};
}

function client(program,args,output=false) {
  const password=env.PG_PASSWORD_FILE?readFileSync(env.PG_PASSWORD_FILE,'utf8').trim():env.PGPASSWORD;
  const child=spawn(program,['--no-password','--dbname',env.PGDATABASE,...args],{
    env:{PATH:env.PATH,PGHOST:env.PGHOST,PGPORT:env.PGPORT,PGUSER:env.PGUSER,PGPASSWORD:password},
    stdio:['ignore',output?'pipe':'ignore','ignore']
  });
  const done=new Promise((resolve,reject)=>{
    child.once('error',reject);
    child.once('close',code=>code===0?resolve():reject(Error(program+' failed')));
  });
  return {child,done};
}

function expired(log) {
  // A past scheduled date is not evidence that data was actually erased.
  return log.events.some(e=>e.type==='purge');
}

function archives(id) {
  const pattern=new RegExp('^sirius-'+id+'-([0-9]{13})[.]gcm$');
  return readdirSync(dir).filter(name=>pattern.test(name)).sort().map(name=>({
    name,time:Number(pattern.exec(name)[1])
  }));
}

async function checkDatabase(log) {
  const db=await one(`SELECT details->>'id' AS id FROM migrations WHERE name='ledger'`);
  if (db?.id!==log.id || (await one("SELECT to_regclass('sirius_restore_pending') AS pending")).pending)
    throw Error('Database and ledger mismatch or unfinished restore');
}

export async function snapshot() {
  const log=config();
  if(expired(log)) throw Error('Retention expired');
  await checkDatabase(log);
  const iv=randomBytes(12);
  const cipher=createCipheriv('aes-256-gcm',log.key,iv);
  cipher.setAAD(Buffer.from(log.id));
  const tmp=join(dir,'.snapshot-'+randomUUID());
  const name='sirius-'+log.id+'-'+Date.now()+'.gcm';
  appendFileSync(tmp,iv,{flag:'wx',mode:0o600});
  try {
    const {child,done}=client('pg_dump',['--format=custom','--no-owner','--no-privileges'],true);
    try {
      await Promise.all([done,pipeline(child.stdout,cipher,createWriteStream(tmp,{flags:'a'}))]);
    } catch(error) { child.kill(); throw error; }
    appendFileSync(tmp,cipher.getAuthTag(),{flush:true});
    if(expired(ledger())) throw Error('Retention expired during snapshot');
    linkSync(tmp,join(dir,name));
    return name;
  } finally { unlinkSync(tmp); }
}

export async function restore(name) {
  const log=config();
  if (expired(log) || !name || name!==basename(name) ||
      !archives(log.id).some(a=>a.name===name && a.time>Date.now()-keep*day)) throw Error('Unknown or expired snapshot');
  const archive=join(dir,name);
  const stat=lstatSync(archive);
  if(!stat.isFile() || stat.size<=28) throw Error('Truncated snapshot');
  const iv=Buffer.alloc(12),tag=Buffer.alloc(16);
  const fd=openSync(archive,'r');
  try {
    if(readSync(fd,iv,0,12,0)!==12 || readSync(fd,tag,0,16,stat.size-16)!==16) throw Error('Truncated snapshot');
  } finally { closeSync(fd); }
  const decipher=createDecipheriv('aes-256-gcm',log.key,iv);
  decipher.setAAD(Buffer.from(log.id));
  decipher.setAuthTag(tag);
  // Authenticate the entire archive before pg_restore sees any bytes.
  // The private temporary file is on the verified encrypted filesystem.
  const tmp=join(dir,'.restore-'+randomUUID());
  try {
    await pipeline(createReadStream(archive,{start:12,end:stat.size-17}),decipher,
      createWriteStream(tmp,{flags:'wx',mode:0o600}));
    if(await one("SELECT 1 FROM pg_tables WHERE schemaname NOT IN ('pg_catalog','information_schema') LIMIT 1"))
      throw Error('Restore to an empty database only');
    await query('CREATE TABLE sirius_restore_pending (started_at timestamptz DEFAULT now())');
    await client('pg_restore',['--single-transaction','--exit-on-error','--no-owner','--no-privileges',tmp]).done;
    await transaction(async()=>{
      const latest=ledger();
      const entry=await one("SELECT details FROM migrations WHERE name='ledger'");
      if(entry?.details.id!==latest.id || expired(latest)) throw Error('Database not eligible for recovery');
      await replay(latest.events);
      await query('DROP TABLE sirius_restore_pending');
    });
  } finally { if(existsSync(tmp)) unlinkSync(tmp); }
}

export async function maintain(check=false) {
  const log=config();
  await checkDatabase(log);
  const list=archives(log.id);
  const gone=expired(log);
  const age=Date.now()-(list.at(-1)?.time || 0);
  if(check) {
    if(gone ? list.length : age>day+3600000) throw Error('Backup maintenance overdue');
    return;
  }
  if(!gone && age>=day) await snapshot();
  for(const item of list) if(gone || item.time<=Date.now()-keep*day) unlinkSync(join(dir,item.name));
}

if(process.argv[1] && import.meta.url===pathToFileURL(process.argv[1]).href) {
  try {
    switch(process.argv[2]) {
      case 'daily':
        for(;;) {
          try { await maintain(); } catch { console.error('Backup maintenance failed. Check configuration and storage.'); }
          await sleep(60000);
        }
      case 'check': await maintain(true); break;
      case 'snapshot': console.log(await snapshot()); break;
      case 'restore': await restore(process.argv[3]); console.log('Recovery complete'); break;
      default: throw Error('Expected daily, check, snapshot or restore <file>');
    }
  } finally { await pool.end(); }
}
