import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { createHash } from 'node:crypto';
import { once } from 'node:events';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import test from 'node:test';
import { setTimeout as delay } from 'node:timers/promises';

async function startBackend(t, allowedEmail, options = {}) {
  const dir = mkdtempSync(join(tmpdir(), 'sirius-catalog-'));
  const path = join(dir, 'test.sqlite');
  const allowlist = join(dir, 'emails.txt');
  if (allowedEmail) writeFileSync(allowlist, allowedEmail);
  const server = spawn(process.execPath, ['--import', './fixtures/mailbox.mjs', 'server.mjs'], {
    cwd: import.meta.dirname, windowsHide: true,
    stdio: ['ignore', 'pipe', 'pipe', 'ipc'],
    env: { ALLOW_ANY_EMAIL: 'true', HOST: '127.0.0.1', PORT: '0', NODE_ENV: 'test', SIRIUS_DB_PATH: path,
      ...options,
      ...(allowedEmail ? { ALLOWED_EMAILS_FILE: allowlist } : {}) },
  });
  t.after(async () => {
    if (server.exitCode === null && server.signalCode === null) {
      const closed = once(server, 'close');
      server.kill();
      await closed;
    }
    rmSync(dir, { recursive: true, force: true });
  });
  const [line] = await once(server.stdout, 'data');
  const base = line.toString().match(/http:\/\/localhost:(\d+)/)[1];
  const mailbox = [];
  server.on('message', message => mailbox.push(message));
  return { url: `http://127.0.0.1:${base}/api/v1`, path, allowlist, mailbox };
}

test('revoking admission invalidates all sessions and prevents new ones', { timeout: 15000 }, async t => {
  const email = 'revocation@example.test';
  const { url, allowlist, mailbox } = await startBackend(t, email);
  const post = (route, body) => fetch(url + '/auth/' + route, { method: 'POST', body: JSON.stringify(body) });
  const credentials = { email, password: 'test-password-123' };
  const response = await (await post('register', credentials)).json();
  assert.ok(!('debugCode' in response));
  assert.equal(mailbox[0].purpose, 'verify');
  const first = await (await post('verify-email', { email, code: mailbox[0].code })).json();
  const second = await (await post('login', credentials)).json();
  const get = (session, path) => fetch(url + path, { headers: { Authorization: 'Bearer ' + session.token } });
  assert.equal((await get(first, '/users/me')).status, 200);
  assert.equal((await get(second, '/users/me')).status, 200);
  assert.equal((await get(first, '/participants')).status, 403);
  assert.equal((await get(first, '/participants/' + 'b'.repeat(32) + '/avatar')).status, 403);
  writeFileSync(allowlist, '');
  assert.equal((await get(first, '/users/me')).status, 401);
  assert.equal((await post('login', credentials)).status, 403);
  writeFileSync(allowlist, email);
  assert.equal((await get(second, '/users/me')).status, 401);
  assert.equal((await post('login', credentials)).status, 200);
});

test('SMTP failure preserves the prior code and password, reset is single-use', async t => {
  const email = 'delivery@example.test';
  const { url, mailbox, path } = await startBackend(t, email, { FAIL_DELIVERY: '2' });
  const post = (route, body) => fetch(url + '/auth/' + route, { method: 'POST', body: JSON.stringify({ email, ...body }) });
  const password = 'initial-test-password';
  assert.equal((await post('register', { password })).status, 200);
  assert.match(mailbox[0].code, /^\d{6}$/);
  assert.equal((await post('resend-code')).status, 429);
  const db = new DatabaseSync(path);
  db.exec('UPDATE email_challenges SET sent_at=sent_at-61000; UPDATE rate_events SET at=at-61000');
  db.close();
  assert.equal((await post('register', { password: 'replacement-password' })).status, 503);
  assert.equal((await post('verify-email', { code: mailbox[0].code })).status, 201);
  assert.equal((await post('login', { password })).status, 200);
  const reset = await post('reset/request');
  assert.equal(reset.status, 200);
  assert.ok(!('debugCode' in await reset.json()));
  for (let i = 0; i < 100 && mailbox.length < 2; i++) await delay(10);
  assert.equal(mailbox[1].purpose, 'reset');
  const body = { newPassword: 'new-test-password', code: mailbox[1].code };
  assert.equal((await post('reset/confirm', body)).status, 200);
  assert.equal((await post('reset/confirm', body)).status, 400);
  assert.equal((await post('login', { password: body.newPassword })).status, 200);
});

for (const ai of [false, true]) {
  test('recommendations filter inactive profiles and upcoming meetings, AI=' + ai, {
    skip: ai && process.env.TEST_SIRIUS_AI !== 'true', timeout: 120000,
  }, async t => {
    const { url, path } = await startBackend(t, null, {
      SIRIUS_AI: String(ai), SystemRoot: process.env.SystemRoot, PATH: process.env.PATH,
      USERPROFILE: process.env.USERPROFILE, TEMP: process.env.TEMP, HOME: process.env.HOME,
    });
    const db = new DatabaseSync(path);
    const [me, peer, related, hidden, inactive] = ['a','b','c','d','e'].map(c => c.repeat(32));
    for (const id of [me, peer, related, hidden, inactive]) {
      db.prepare("INSERT INTO users VALUES(?,?,'','','',?,'','')").run(id, id+'@example.test', id === inactive ? 'deleted' : 'active');
      db.prepare("INSERT INTO profiles(user_id,completed,interests_json,updated_at) VALUES(?,?,?,'')")
        .run(id, id === hidden ? 0 : 1, JSON.stringify([id === related ? 'нейронауки' : 'нейробиология']));
    }
    db.prepare("INSERT INTO sessions VALUES(?,?,?,'')").run(createHash('sha256').update('token').digest('hex'), me, Date.now()+150000);
    db.close();
    const endpoint = url + '/recommendations';
    assert.equal((await fetch(endpoint)).status, 401);
    const get = async () => (await fetch(endpoint, { headers: { Authorization: 'Bearer token' } })).json();
    let result = await get();
    while (['loading','indexing'].includes(result.model)) {
      await delay(300);
      result = await get();
    }
    assert.equal(result.model, ai ? 'ready' : 'disabled');
    assert.deepEqual(result.recommendations.map(r => r.candidateId), ai ? [peer, related] : [peer]);
    assert.equal(result.recommendations[0].reasonCode, 'common_interest');
    if (ai) assert.equal(result.recommendations[1].reasonCode, 'related_topic');
    const edit = new DatabaseSync(path);
    edit.prepare("INSERT INTO meetings VALUES(1,?,?,'test','2099-05-17T06:00:00.000Z','04','','confirmed')").run(peer, me);
    edit.prepare('UPDATE profiles SET interests_json=? WHERE user_id=?').run('["физика"]', related);
    edit.close();
    assert.deepEqual((await get()).recommendations, []);
  });
}

test('live directory reports additions, changed details, ranking and removal without a reload', { timeout: 30000 }, async t => {
  const { url, mailbox } = await startBackend(t);
  async function user(email) {
    const post = (path, fields) => fetch(url + '/auth/' + path, {
      method: 'POST', body: JSON.stringify({ email, ...fields }),
    });
    assert.equal((await post('register', { password: 'directory-test-password' })).status, 200);
    const session = await (await post('verify-email', { code: mailbox.at(-1).code })).json();
    return { Authorization: 'Bearer ' + session.token };
  }
  const update = async (headers, fullName, interest) => {
    const response = await fetch(url + '/users/me/profile', {
      method: 'PUT', headers, body: JSON.stringify({
        fullName, organization: 'Демо', positionStatus: 'Стажёр', category: 'Студент',
        about: 'Интересы — ' + interest, interests: [interest], phone: '',
      }),
    });
    assert.equal(response.status, 200);
  };
  const me = await user('me@example.test');
  const peer = await user('peer@example.test');
  const endpoint = url + '/participants?live=1';
  assert.equal((await fetch(endpoint, { headers: peer })).status, 403);
  await update(me, 'Лиза Лапина', 'Шахматы');
  const read = async revision => {
    const response = await fetch(endpoint + (revision ? '&since=' + revision : ''),
      { headers: me, signal: AbortSignal.timeout(5000) });
    assert.equal(response.status, 200);
    return response.json();
  };
  let current = await read();
  assert.equal(current.total, 1);
  assert.deepEqual(current.participants, []);
  const change = async action => {
    const pending = read(current.revision);
    await delay(100);
    await action();
    const next = await pending;
    assert.notEqual(current.revision, next.revision);
    current = next;
  };
  await change(() => update(peer, 'Анна Речная', 'Шахматы'));
  assert.equal(current.total, 2);
  assert.equal(current.participants.length, 1);
  assert.equal(current.recommendations[0].candidateId, current.participants[0].id);
  assert.ok(!('email' in current.participants[0]) && !('phone' in current.participants[0]));
  const updated = current.participants[0].updatedAt;
  await change(() => update(peer, 'Майя Речная', 'Музыка'));
  assert.equal(current.total, 2);
  assert.notEqual(current.participants[0].updatedAt, updated);
  assert.equal(current.participants[0].fullName, 'Майя Речная');
  assert.equal(current.participants[0].about, 'Интересы — Музыка');
  assert.deepEqual(current.recommendations, []);
  await change(() => update(me, 'Лиза Лапина', ''));
  assert.equal(current.recommendations[0].reasonCode, 'same_category');
  assert.equal(current.recommendations[0].score, 0);
  await change(() => fetch(url + '/users/me/delete', { method: 'POST', headers: peer, body: JSON.stringify({ password: 'directory-test-password' }) }));
  assert.equal(current.total, 1);
  assert.deepEqual(current.participants, []);
  assert.deepEqual(current.recommendations, []);
});

test('lazy avatars preserve catalog visibility, authentication and the legacy response', { timeout: 15000 }, async t => {
  const { url: base, path } = await startBackend(t);
  const url = base + '/participants';
  const db = new DatabaseSync(path);
  const jpeg = Buffer.from([255, 216, 255, 217]);
  const [me, visible, missing, incomplete, deleted] = ['a', 'b', 'c', 'd', 'e'].map(c => c.repeat(32));
  try {
    for (const id of [me, visible, missing, incomplete, deleted]) {
      db.prepare("INSERT INTO users VALUES(?,?,'','','',?,'','')").run(id, id + '@example.test', id === deleted ? 'deleted' : 'active');
      db.prepare(`INSERT INTO profiles(user_id,full_name,avatar_data,completed,updated_at)
        VALUES(?,?,?,?,'')`).run(id, id, id === missing ? null : jpeg, id === incomplete ? 0 : 1);
    }
    db.prepare("INSERT INTO sessions VALUES(?,?,?,'')").run(createHash('sha256').update('test').digest('hex'), me, Date.now() + 60000);
  } finally { db.close(); }
  const auth = { headers: { Authorization: 'Bearer test' } };
  const legacy = await (await fetch(url, auth)).json();
  assert.equal(legacy.participants[0].avatarBase64, jpeg.toString('base64'));
  const result = await (await fetch(url + '?avatars=lazy', auth)).json();
  assert.deepEqual(result.participants.map(p => [p.id, p.hasAvatar]), [[visible, true], [missing, false]]);
  assert.ok(result.participants.every(p => !('avatarBase64' in p)));
  const avatar = id => url + '/' + id + '/avatar';
  assert.equal((await fetch(avatar(visible))).status, 401);
  for (const id of [me, missing, incomplete, deleted]) assert.equal((await fetch(avatar(id), auth)).status, 404);
  const response = await fetch(avatar(visible), auth);
  assert.equal(response.headers.get('content-type'), 'image/jpeg');
  assert.deepEqual(Buffer.from(await response.arrayBuffer()), jpeg);
});

test('revocation changes other participants’ views and releases both kinds of reservations before any request by the revoked user', async t => {
  const { url, allowlist, path } = await startBackend(t, 'a@example.test\nb@example.test');
  const db = new DatabaseSync(path);
  const a = 'a'.repeat(32), b = 'b'.repeat(32);
  try {
    for (const id of [a, b]) {
      db.prepare("INSERT INTO users VALUES(?,?,'','','','active','','')").run(id, id[0] + '@example.test');
      db.prepare(`INSERT INTO profiles(user_id,full_name,completed,avatar_data,email_visibility,category,updated_at)
        VALUES(?,?,1,X'FF','everyone','Студент','')`).run(id, id);
      db.prepare("INSERT INTO sessions VALUES(?,?,?,'')").run(createHash('sha256').update(id).digest('hex'), id, Date.now()+60000);
    }
    const get = (path, token = a) => fetch(url + path, { headers: { Authorization: 'Bearer ' + token } });
    const initial = await (await get('/participants?live=1')).json();
    assert.equal(initial.recommendations[0].candidateId, b);
    assert.equal((await get('/participants/' + b + '/contacts')).status, 200);
    for (const [i, status] of ['pending','confirmed'].entries()) {
      db.prepare("INSERT INTO meetings VALUES(?,?,?,?,?,'04','',?)").run(i+1, b, a, status, '2099-01-0' + (i+1), status);
    }
    writeFileSync(allowlist, 'a@example.test');
    const next = await (await get('/participants?live=1')).json();
    assert.notEqual(initial.revision, next.revision);
    assert.deepEqual(next.participants, []);
    assert.deepEqual(next.recommendations, []);
    for (const endpoint of ['contacts','avatar']) assert.equal((await get('/participants/' + b + '/' + endpoint)).status, 404);
    assert.equal((await get('/meetings/availability?peerId=' + b)).status, 404);
    assert.equal(db.prepare("SELECT COUNT(*) AS n FROM meetings WHERE status='cancelled'").get().n, 2);
    assert.equal(db.prepare('SELECT COUNT(*) AS n FROM sessions WHERE user_id=?').get(b).n, 0);
    assert.ok((await (await get('/meetings')).json()).meetings.every(m => m.peer.fullName !== b));
    writeFileSync(allowlist, 'a@example.test\nb@example.test');
    assert.equal((await get('/participants/' + b + '/contacts')).status, 200);
    assert.equal((await get('/users/me', b)).status, 401);
    assert.equal(db.prepare("SELECT COUNT(*) AS n FROM meetings WHERE status='cancelled'").get().n, 2);
  } finally { db.close(); }
});

test('idle expiry slides, logout affects one session and logout-all revokes both', async t => {
  const { url, mailbox, path } = await startBackend(t);
  const email = 'logout@example.test', password = 'logout-test-password';
  const post = (action, fields = {}, token) => fetch(url + '/auth/' + action, {
    method: 'POST', body: JSON.stringify({email, ...fields}), headers: token ? {Authorization: 'Bearer '+token} : {},
  });
  await post('register', {password});
  const first = (await (await post('verify-email', {code: mailbox[0].code})).json()).token;
  const login = async () => (await (await post('login', {password})).json()).token;
  const second = await login();
  const me = token => fetch(url + '/users/me', {headers: {Authorization: 'Bearer '+token}});
  const db = new DatabaseSync(path);
  try {
    db.exec('UPDATE sessions SET expires_at=' + (Date.now()+60000));
    assert.equal((await me(first)).status, 200);
    assert.ok(db.prepare('SELECT MAX(expires_at) AS end FROM sessions').get().end > Date.now()+29*86400000);
    assert.equal((await post('logout', {}, first)).status, 200);
    assert.equal((await me(first)).status, 401);
    assert.equal((await me(second)).status, 200);
    const third = await login();
    assert.equal((await post('logout-all', {}, third)).status, 200);
    assert.equal((await me(second)).status, 401);
    assert.equal((await me(third)).status, 401);
    const last = await login();
    db.exec('UPDATE sessions SET expires_at=0');
    assert.equal((await me(last)).status, 401);
  } finally { db.close(); }
});

test('reset hides SMTP errors, quota and account existence, default registration is closed', async t => {
  const { url, mailbox } = await startBackend(t, 'safe@example.test', { FAIL_DELIVERY: '2' });
  const post = (action, email, fields = {}) => fetch(url + '/auth/' + action, {method:'POST',body:JSON.stringify({email,...fields})});
  const email = 'safe@example.test';
  await post('register', email, {password:'test-password-123'});
  await post('verify-email', email, {code:mailbox[0].code});
  const reset = async address => {
    const response = await post('reset/request', address);
    assert.equal(response.status, 200);
    return response.text();
  };
  const unknown = await reset('other@example.test');
  assert.equal(await reset(email), unknown);
  assert.equal(await reset(email), unknown);
  const locked = await startBackend(t, null, {ALLOW_ANY_EMAIL:'false'});
  assert.equal((await fetch(locked.url+'/auth/register', { method:'POST', body:JSON.stringify({email,password:'test-password-123'}) })).status,403);
});
