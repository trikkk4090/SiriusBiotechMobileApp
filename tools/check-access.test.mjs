import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { createServer } from 'node:http';
import { once } from 'node:events';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import { promisify } from 'node:util';

const command = fileURLToPath(new URL('check-access.mjs', import.meta.url));
const check = (...args) => promisify(execFile)(process.execPath, [command, ...args]);
const healthy = { ok: true, service: 'sirius-api', database: 'postgresql', model: 'ready', mail: 'mailpit' };

test('read-only check distinguishes the mobile API from unrelated healthy sites', async t => {
  let health = healthy;
  let accountStatus = 401;
  const requests = [];
  const server = createServer((req, res) => {
    requests.push([req.method, req.url, req.headers.authorization]);
    res.setHeader('Content-Type', 'application/json');
    if (req.url === '/mobile/health') return res.end(JSON.stringify(health));
    res.statusCode = accountStatus;
    if (accountStatus === 302) res.setHeader('Location', '/login');
    res.end(JSON.stringify({ error: { code: 'SESSION_EXPIRED' } }));
  });
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  t.after(() => server.close());
  const url = 'http://127.0.0.1:' + server.address().port + '/mobile';
  const { stdout } = await check(url);
  assert.match(stdout, /Mailpit/);
  assert.deepEqual(requests, [
    ['GET', '/mobile/health', undefined],
    ['GET', '/mobile/api/v1/users/me', undefined],
  ]);
  for (health of [{ status: 'ok' }, { ...healthy, demo: true }, { ...healthy, database: 'sqlite' }]) {
    await assert.rejects(check(url), /main Sirius PostgreSQL API/);
  }
  health = { ...healthy, model: 'loading' };
  await assert.rejects(check(url), /not ready/);
  health = healthy;
  accountStatus = 302;
  await assert.rejects(check(url + '/'), /HTTP 302/);
  assert.ok(requests.every(([, path]) => path !== '/login'));
});

test('rejects insecure remote URLs and URLs containing credentials', async () => {
  for (const url of ['http://api.example.org/', 'https://user:password@example.org/', 'https://example.org/?token=123']) {
    await assert.rejects(check(url), /Use an HTTPS URL/);
  }
});
