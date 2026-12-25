// Run against the local demo only. Creates and removes a disposable participant and post.
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';

const api = 'http://127.0.0.1:' + (process.env.SIRIUS_API_PORT || 18080);
const admin = 'http://127.0.0.1:' + (process.env.SIRIUS_ADMIN_PORT || 8081);
const inbox = 'http://127.0.0.1:' + (process.env.SIRIUS_MAIL_PORT || 8025);
const key = process.env.SIRIUS_DEMO_ADMIN_KEY || 'sirius-demo';

async function call(url, token, data, method = data ? 'POST' : 'GET') {
  const response = await fetch(url, {
    method, redirect: 'error', signal: AbortSignal.timeout(8000),
    headers: { 'Content-Type': 'application/json', ...(token && { Authorization: 'Bearer ' + token }) },
    body: data && JSON.stringify(data),
  });
  assert.ok(response.ok, method + ' ' + url + ' HTTP ' + response.status);
  return response.status === 204 ? null : response.json();
}

const health = await call(api + '/health');
assert.ok(health.ok && health.demo && health.mail === 'mailpit');
assert.equal((await fetch(api + '/admin/api/posts')).status, 404);
assert.equal((await fetch(admin + '/admin/api/posts')).status, 401);
assert.match(await (await fetch(admin)).text(), /Панель организатора/);
for (const file of ['/admin.css', '/admin.js']) assert.equal((await fetch(admin + file)).status, 200);
const mobile = api + '/api/v1';
const session = await call(mobile + '/auth/login', null, { email: 'lisa@example.test', password: 'SiriusDemo2026' });
const { token } = session;
assert.ok(token && session.user.profileComplete);
assert.ok((await call(mobile + '/participants', token)).participants.length);
assert.ok(Array.isArray((await call(mobile + '/program', token)).sessions));
console.log('OK: demo login, directory, program, admin isolation');
const title = 'Demo check ' + randomUUID();
const posts = admin + '/admin/api/posts';
const row = await call(posts, key, { title, label: 'DRAFT' });
const url = posts + '/' + row.id;
const visible = async () => (await call(mobile + '/news', token)).posts.some(p => p.id === row.id);
try {
  assert.equal(await visible(), false);
  await call(url, key, { label: 'PUBLISHED' }, 'PATCH');
  assert.equal(await visible(), true);
} finally {
  await call(url, key, null, 'DELETE');
  await call(mobile + '/auth/logout', token, {});
}
console.log('OK: draft, publication, mobile sync, removal');
const password = randomUUID();
const email = randomUUID() + '@example.test';
await call(mobile + '/auth/register', null, { email, password });
const messages = (await call(inbox + '/api/v1/messages')).messages;
const letter = messages.find(msg => msg.To.some(to => to.Address === email));
assert.ok(letter, 'Registration email missing');
const message = await call(inbox + '/api/v1/message/' + letter.ID);
const code = message.Text.match(/\b\d{6}\b/)?.[0];
assert.ok(code, 'No code in email');
const verified = await call(mobile + '/auth/verify-email', null, { email, code });
assert.ok(verified.token);
await call(mobile + '/users/me/delete', verified.token, { password });
console.log('OK: registration, Mailpit, verification, cleanup');
