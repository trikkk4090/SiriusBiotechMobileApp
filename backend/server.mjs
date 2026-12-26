// SQLite is reserved for the isolated demonstration.
if(process.env.SIRIUS_DEMO==='true') await import('./sqlite-demo.mjs');
else await import('./pg/api.mjs');
