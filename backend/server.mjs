// Only the isolated expert stand and regression fixtures use the legacy SQLite implementation.
const env=process.env;
const fixture=env.HOST==='127.0.0.1' && env.PORT==='0' && !!env.SIRIUS_DB_PATH &&
  ['test','development'].includes(env.NODE_ENV);
if(env.SIRIUS_DEMO==='true' || fixture) await import('./sqlite-demo.mjs');
else await import('./pg/api.mjs');
