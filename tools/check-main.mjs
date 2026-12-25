// Test only a disposable, local Mailpit-backed installation.
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { setTimeout as delay } from 'node:timers/promises';

const api = 'http://127.0.0.1:' + (process.env.SIRIUS_MAIN_PORT || 8080);
const inbox = 'http://127.0.0.1:' + (process.env.SIRIUS_MAIN_MAIL_PORT || 8026);
const admin = 'http://127.0.0.1:' + (process.env.SIRIUS_MAIN_ADMIN_PORT || 8082);
async function call(url, method = 'GET', token, body) {
  const response = await fetch(url, {
    method, redirect: 'error', signal: AbortSignal.timeout(12000),
    headers: { 'Content-Type': 'application/json', ...(token && { Authorization: 'Bearer ' + token }) },
    body: body && JSON.stringify(body),
  });
  assert.ok(response.ok, method + ' ' + url + ' returned ' + response.status);
  return response.json();
}
const health = await call(api + '/health');
assert.ok(health.ok && !health.demo && health.mail === 'mailpit' && health.content === 'local');
assert.equal(health.model, 'ready');
assert.equal((await fetch(admin + '/admin/api/posts')).status, 401);
assert.equal((await fetch(api + '/admin/api/posts')).status, 404);
const base = api + '/api/v1';
const created = [];
async function participant(name, interest) {
  const password = randomUUID();
  const email = 'qa' + (created.length + 1) + '@example.test';
  await call(base + '/auth/register', 'POST', null, { email });
  const messages = (await call(inbox + '/api/v1/messages')).messages;
  const item = messages.find(m => m.To.some(t => t.Address === email));
  assert.ok(item, 'No email in Mailpit');
  const mail = await call(inbox + '/api/v1/message/' + item.ID);
  const code = mail.Text.match(/\b\d{6}\b/)?.[0];
  assert.ok(code);
  const session = await call(base + '/auth/verify-email', 'POST', null, { email, code });
  await call(base + '/users/me/password', 'POST', session.token, { newPassword:password, repeat:password });
  created.push({ token: session.token, password });
  await call(base + '/users/me/profile', 'PUT', session.token, {
    acceptedVersion: session.user.policyVersion, fullName: name, organization: 'Тест', category: 'Студент', positionStatus: 'Стажёр', interests: [interest],
  });
  return session;
}
try {
  const a = await participant('Проверка один', 'нейробиология');
  const b = await participant('Проверка два', 'нейронауки');
  let result;
  for (let i = 0; i < 120; i++) {
    result = await call(base + '/recommendations', 'GET', a.token);
    if (result.model === 'ready') break;
    await delay(500);
  }
  assert.equal(result.model, 'ready');
  assert.ok(result.recommendations.some(r => r.candidateId === b.user.id && r.reasonCode === 'related_topic'));
  console.log('OK: Mailpit, two profiles, authenticated recommendations, SiriusAI related_topic');
} finally {
  for (const { token, password } of created) await call(base + '/users/me/delete', 'POST', token, { password });
}
