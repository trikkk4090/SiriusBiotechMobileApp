import {existsSync} from 'node:fs';
import {pool,query,one,transaction} from './database.mjs';
import {bindLedger} from './lifecycle.mjs';
import {migrate} from './migrate.mjs';

try {
  if ((await one("SELECT to_regclass('sirius_restore_pending') AS pending")).pending)
    throw Error('Recovery incomplete');
  await migrate({requireExisting:existsSync('/app/data/postgres-initialized')});
  await transaction(async()=>{
    await bindLedger();
    await query(`GRANT SELECT,INSERT,UPDATE,DELETE ON ALL TABLES IN SCHEMA public TO sirius_runtime;
      REVOKE TRUNCATE ON ALL TABLES IN SCHEMA public FROM sirius_runtime;
      REVOKE INSERT,UPDATE,DELETE,TRUNCATE ON migrations FROM sirius_runtime;
      REVOKE INSERT,DELETE,TRUNCATE ON forum FROM sirius_runtime;
      REVOKE UPDATE,DELETE ON admin_audit_log FROM sirius_runtime;
      GRANT USAGE,SELECT ON ALL SEQUENCES IN SCHEMA public TO sirius_runtime`);
  });
} finally { await pool.end(); }
