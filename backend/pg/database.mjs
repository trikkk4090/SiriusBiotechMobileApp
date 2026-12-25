import pg from 'pg';
import { AsyncLocalStorage } from 'node:async_hooks';
import { readFileSync } from 'node:fs';

const env = process.env;
if (!env.PGDATABASE || !env.PGUSER || !env.PGHOST) throw Error('Configure PGDATABASE, PGUSER and PGHOST');
const options = {
  password: env.PG_PASSWORD_FILE ? readFileSync(env.PG_PASSWORD_FILE,'utf8').trim() : env.PGPASSWORD,
  connectionTimeoutMillis: 8000, statement_timeout: 20000, idle_in_transaction_session_timeout: 30000,
  application_name: 'sirius',
};
export const pool = new pg.Pool({ ...options, max: Number(env.PGPOOL_SIZE || 16) });
pool.on('error', () => console.error('Lost idle PostgreSQL connection'));
const scope = new AsyncLocalStorage();
// Reuse execution plans per connection for fixed, parameterized statements.
const statements=new Map();
export function query(sql, values=[]) {
  const db=scope.getStore() || pool;
  if(!values.length || typeof sql!=='string') return db.query(sql,values);
  if(!statements.has(sql))statements.set(sql,'sirius_'+statements.size);
  return db.query({name:statements.get(sql),text:sql,values});
}
export const rows = async (sql, ...values) => (await query(sql,values)).rows;
export const one = async (sql, ...values) => (await rows(sql,...values))[0];

export async function transaction(work) {
  if (scope.getStore()) return work();
  const client = await pool.connect();
  try {
    await client.query('BEGIN');
    const result = await scope.run(client, work);
    await client.query('COMMIT');
    return result;
  } catch (e) {
    await client.query('ROLLBACK').catch(() => {});
    throw e;
  } finally { client.release(); }
}

export async function lock(key) {
  if (!scope.getStore()) throw Error('Expected transaction');
  await query('SELECT pg_advisory_xact_lock(hashtextextended($1,0))',[key]);
}

export function listen(onChange) {
  let stopped = false, client;
  async function connect() {
    const current = client = new pg.Client(options);
    current.on('notification', msg => onChange(msg.payload));
    current.on('error', () => current.end().catch(() => {}));
    current.once('end', () => { if (!stopped) setTimeout(connect, 1000).unref(); });
    try {
      await current.connect();
      await current.query('LISTEN sirius_changes');
      onChange('profiles');
    } catch { await current.end().catch(() => {}); }
  }
  void connect();
  return () => { stopped = true; return client.end(); };
}

export const statement = sql => ({
  get:(...args)=>one(sql,...args), all:(...args)=>rows(sql,...args), run:(...args)=>query(sql,args),
});
