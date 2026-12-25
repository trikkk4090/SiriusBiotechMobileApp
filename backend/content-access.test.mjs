import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { scryptSync, createHash } from 'node:crypto';
import { once } from 'node:events';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { createServer } from 'node:http';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createInterface } from 'node:readline';
import { DatabaseSync } from 'node:sqlite';
import test from 'node:test';
import { setTimeout as delay } from 'node:timers/promises';

const organizerCode = 'fake-organizer-code';
const panelCookie = 'panel_session=fake-panel-session';
const adminToken = 'fake-local-admin-token';
const participant = { Authorization: 'Bearer fake-participant-token' };

async function startBackend(t, settings = {}) {
  const dir = mkdtempSync(join(tmpdir(), 'sirius-content-'));
  const dbPath = join(dir, 'test.sqlite');
  const roster = join(dir, 'emails.txt');
  writeFileSync(roster, 'user@example.test\nother@example.test');
  if (settings.operators) {
    settings.SIRIUS_CONTENT_OPERATORS_FILE = join(dir, 'operators.json');
    writeFileSync(settings.SIRIUS_CONTENT_OPERATORS_FILE, JSON.stringify(settings.operators));
    delete settings.operators;
  }
  const server = spawn(process.execPath, ['server.mjs'], {
    cwd: import.meta.dirname, windowsHide: true,
    env: { ALLOWED_EMAILS_FILE: roster, HOST: '127.0.0.1', PORT: '0', NODE_ENV: 'development', SIRIUS_DB_PATH: dbPath, ...settings },
  });
  t.after(async () => {
    if (server.exitCode === null && server.signalCode === null) {
      const closed = once(server, 'close');
      server.kill();
      await closed;
    }
    rmSync(dir, { recursive: true, force: true });
  });
  let mobilePort;
  let adminPort;
  const lines = createInterface({ input: server.stdout });
  for await (const line of lines) {
    mobilePort ??= line.match(/Sirius API listening on 127\.0\.0\.1:(\d+)/)?.[1];
    adminPort ??= line.match(/Local content admin API listening on http:\/\/127\.0\.0\.1:(\d+)/)?.[1];
    if (mobilePort && (adminPort || !(settings.SIRIUS_LOCAL_CONTENT_TOKEN || settings.SIRIUS_CONTENT_OPERATORS_FILE))) break;
  }
  assert.ok(mobilePort && (adminPort || !(settings.SIRIUS_LOCAL_CONTENT_TOKEN || settings.SIRIUS_CONTENT_OPERATORS_FILE)), 'Backend listeners did not start');

  const db = new DatabaseSync(dbPath);
  try {
    db.prepare("INSERT INTO users VALUES('test-user','user@example.test','','','','active','','')").run();
    db.prepare("INSERT INTO profiles(user_id,category,completed,updated_at) VALUES('test-user','Организатор',1,'')").run();
    db.prepare("INSERT INTO sessions VALUES(?,'test-user',?,'')")
      .run(createHash('sha256').update('fake-participant-token').digest('hex'), Date.now() + 60_000);
  } finally { db.close(); }
  return { mobile: `http://127.0.0.1:${mobilePort}`, admin: `http://127.0.0.1:${adminPort}`, dbPath };
}

test('favorites follow the signed-in participant across sessions and stay out of shared panel data', async t => {
  const sessionId = 'Room A/1 + вопрос?';
  const panel = createServer((req, res) => {
    if (req.url === '/admin/login') return res.setHeader('Set-Cookie', panelCookie).end();
    res.end(JSON.stringify([
      { id: sessionId, title: 'Session', date: '2027-05-17', label: 'PUBLISHED' },
      { id: 'hidden', title: 'Draft', date: '2027-05-17', label: 'DRAFT' },
    ]));
  });
  panel.listen(0, '127.0.0.1');
  t.after(() => { panel.close(); panel.closeAllConnections(); });
  await once(panel, 'listening');
  let db;
  t.after(() => db?.close());
  const { mobile, dbPath } = await startBackend(t, {
    SIRIUS_CONTENT_BASE_URL: `http://127.0.0.1:${panel.address().port}/admin/`, SIRIUS_CONTENT_ADMIN_CODE: organizerCode,
  });
  db = new DatabaseSync(dbPath);
  db.exec(`INSERT INTO users VALUES('other','other@example.test','','','','active','','');
    INSERT INTO profiles(user_id,completed,updated_at) VALUES('other',1,'')`);
  const addSession = (id, token) => {
    db.prepare("INSERT INTO sessions VALUES(?,?,?,'')").run(createHash('sha256').update(token).digest('hex'), id, Date.now() + 60_000);
    return { Authorization: 'Bearer ' + token };
  };
  const other = addSession('other', 'second-participant');
  const program = async headers => (await (await fetch(mobile + '/api/v1/program', { headers })).json()).favoriteSessionIds;
  const change = (headers, method, id = sessionId) =>
    fetch(mobile + '/api/v1/users/me/favorites?sessionId=' + encodeURIComponent(id), { headers, method });
  assert.equal((await change({}, 'PUT')).status, 401);
  assert.equal((await change(participant, 'PUT', 'hidden')).status, 404);
  assert.deepEqual(await program(participant), []);
  for (let i = 0; i < 2; i++) {
    assert.deepEqual((await (await change(participant, 'PUT')).json()).favoriteSessionIds, [sessionId]);
  }
  const secondDevice = addSession('test-user', 'another-device');
  assert.deepEqual(await program(secondDevice), [sessionId]);
  assert.deepEqual(await program(other), []);
  await change(other, 'PUT');
  await change(secondDevice, 'DELETE');
  assert.deepEqual(await program(participant), []);
  assert.deepEqual(await program(other), [sessionId]);
  db.prepare("UPDATE users SET password_salt='test',password_hash=? WHERE id='other'").run(scryptSync('test-password', 'test', 64).toString('hex'));
  assert.equal((await fetch(mobile + '/api/v1/users/me/delete', { method: 'POST', headers: other, body: JSON.stringify({password:'test-password'}) })).status, 200);
  assert.equal(db.prepare('SELECT COUNT(*) AS count FROM program_favorites').get().count, 0);
});

test('mobile content uses a server-side panel session and returns only participant data', { timeout: 15_000 }, async t => {
  const calls = [];
  let redirectPosts = false;
  const unpublished = { id: 'draft', title: 'Unpublished', label: 'DRAFT', date: '2027-01-01' };
  const panel = createServer(async (req, res) => {
    const body = await Array.fromAsync(req);
    calls.push({ path: req.url, method: req.method, cookie: req.headers.cookie, auth: req.headers.authorization,
      body: Buffer.concat(body).toString() });
    if (req.url === '/admin/login') {
      res.setHeader('Set-Cookie', `${panelCookie}; HttpOnly`);
      return res.end(JSON.stringify({ code: organizerCode }));
    }
    if (req.url === '/admin/api/posts') {
      if (redirectPosts) return res.writeHead(302, { Location: '/admin' }).end(organizerCode);
      res.setHeader('Set-Cookie', `${panelCookie}; HttpOnly`);
      return res.end(JSON.stringify([unpublished, {
        id: 'news-1', title: 'Published', label: 'PUBLISHED', organizerCode, url: 'https://panel.example.test/admin',
      }]));
    }
    if (req.url === '/admin/api/sessions') {
      return res.end(JSON.stringify([unpublished, {
        id: 'session-1', title: 'Session', label: 'ADAPTED2027', date: '2027-01-01',
        speakers: [{ name: 'Speaker', code: organizerCode }], organizerCode,
      }]));
    }
    res.writeHead(404).end();
  });
  panel.listen(0, '127.0.0.1');
  t.after(() => { panel.close(); panel.closeAllConnections(); });
  await once(panel, 'listening');
  const { mobile } = await startBackend(t, {
    SIRIUS_CONTENT_BASE_URL: `http://127.0.0.1:${panel.address().port}`, SIRIUS_CONTENT_ADMIN_CODE: organizerCode,
  });

  for (const resource of ['news', 'program']) {
    assert.equal((await fetch(`${mobile}/api/v1/${resource}`)).status, 401);
  }
  assert.equal(calls.length, 0);

  const responses = await Promise.all(['news', 'program'].map(resource =>
    fetch(`${mobile}/api/v1/${resource}`, { headers: { ...participant, Cookie: 'client_cookie=ignored' } })));
  for (const response of responses) {
    assert.equal(response.status, 200);
    assert.equal(response.headers.get('set-cookie'), null);
    assert.equal(response.headers.get('location'), null);
  }
  const [{ posts }, { sessions }] = await Promise.all(responses.map(response => response.json()));
  assert.deepEqual(posts, [{ id: 'news-1', title: 'Published', label: 'PUBLISHED', description: '',
    date: '', startTime: '', endTime: '', room: '' }]);
  assert.deepEqual(sessions, [{ id: 'session-1', title: 'Session', date: '2027-01-01', startTime: '', endTime: '',
    room: '', description: '', speakers: ['Speaker'], speaker: '' }]);
  assert.deepEqual(calls[0], { path: '/admin/login', method: 'POST', auth: undefined, cookie: undefined,
    body: JSON.stringify({ code: organizerCode }) });
  assert.deepEqual(calls.slice(1).map(call => call.path).sort(), ['/admin/api/posts', '/admin/api/sessions']);
  assert.ok(calls.slice(1).every(call => call.method === 'GET' && call.cookie === panelCookie && !call.auth));

  for (let i = 0; i < 30; i++) {
    const refreshed = await fetch(`${mobile}/api/v1/news?refresh=1`, { headers: participant });
    assert.deepEqual((await refreshed.json()).posts, posts);
  }
  assert.equal(calls.length, 3);
  redirectPosts = true;
  await delay(5_050);
  const failed = await fetch(`${mobile}/api/v1/news?refresh=1`, { headers: participant });
  assert.equal(failed.status, 502);
  assert.equal(failed.headers.get('location'), null);
  assert.equal((await failed.json()).error.code, 'CONTENT_SOURCE_UNAVAILABLE');
  assert.deepEqual(calls.slice(3).map(call => call.path), ['/admin/api/posts']);
});

test('a rejected organizer code pauses login across both content endpoints', { timeout: 15_000 }, async t => {
  let logins = 0;
  const panel = createServer((req, res) => {
    if (req.url === '/admin/login') logins++;
    res.writeHead(403).end();
  });
  panel.listen(0, '127.0.0.1');
  t.after(() => { panel.close(); panel.closeAllConnections(); });
  await once(panel, 'listening');
  const { mobile } = await startBackend(t, {
    SIRIUS_CONTENT_BASE_URL: `http://127.0.0.1:${panel.address().port}`, SIRIUS_CONTENT_ADMIN_CODE: organizerCode,
  });
  for (let i = 0; i < 12; i++) {
    const resource = i === 11 ? 'program' : 'news';
    const response = await fetch(`${mobile}/api/v1/${resource}?refresh=1`, { headers: participant });
    assert.equal(response.status, 502);
    const { error } = await response.json();
    assert.equal(error.code, 'CONTENT_SOURCE_AUTH_FAILED');
    assert.match(error.message, /Панель отклонила вход/);
  }
  assert.equal(logins, 1);
});

test('local content administration is available only on its separate listener with its own token', { timeout: 15_000 }, async t => {
  const { mobile, admin } = await startBackend(t, { SIRIUS_LOCAL_CONTENT_TOKEN: adminToken, SIRIUS_LOCAL_CONTENT_PORT: '0' });
  const localAdmin = { Authorization: `Bearer ${adminToken}` };
  for (const method of ['GET', 'POST', 'OPTIONS']) {
    assert.equal((await fetch(`${mobile}/admin/api/sessions`, { method, headers: localAdmin })).status, 404);
  }
  assert.equal((await fetch(`${mobile}/admin/login`, { method: 'POST', headers: participant })).status, 404);
  assert.equal((await fetch(`${admin}/admin/api/sessions`, { headers: participant })).status, 401);
  const created = await fetch(`${admin}/admin/api/sessions`, {
    method: 'POST', headers: { ...localAdmin, 'Content-Type': 'application/json' },
    body: JSON.stringify({ title: 'Local session', date: '2027-01-01', startTime: '10:00', speakers: ['Speaker'], organizerCode }),
  });
  assert.equal(created.status, 201);
  const { id } = await created.json();
  for (const status of ['DRAFT', 'PUBLISHED']) {
    const response = await fetch(`${admin}/admin/api/sessions`, {
      method: 'POST', headers: localAdmin,
      body: JSON.stringify({ title: status, date: '2027-01-01', status, organizerCode }),
    });
    assert.equal(response.status, 201);
  }
  const response = await fetch(`${mobile}/api/v1/program`, { headers: participant });
  assert.equal(response.status, 200);
  const { sessions } = await response.json();
  assert.deepEqual(sessions.map(session => session.title), ['PUBLISHED', 'Local session']);
  assert.ok(sessions.every(session => !('organizerCode' in session)));
  assert.deepEqual(sessions.slice(1), [{ id, title: 'Local session', date: '2027-01-01',
    startTime: '10:00', endTime: '', room: '', description: '', speakers: ['Speaker'], speaker: '' }]);
});

test('audit identifies editors by authenticated credential and enforces read-only role', async t => {
  const credential = (key, role = 'editor') => ({ role, sha256: createHash('sha256').update(key).digest('hex') });
  const {admin,dbPath} = await startBackend(t, {SIRIUS_LOCAL_CONTENT_PORT:'0', operators:{
    alice:credential('one'), bob:credential('two'), observer:credential('three','reader')
  }});
  const publish = token => fetch(admin+'/admin/api/posts',{method:'POST',headers:{Authorization:'Bearer '+token},
    body:JSON.stringify({title:'Test',actor_id:'fake'})});
  for (const key of ['one','two']) assert.equal((await publish(key)).status,201);
  assert.equal((await publish('three')).status,403);
  const db = new DatabaseSync(dbPath);
  try {
    assert.deepEqual(db.prepare('SELECT actor_id FROM admin_audit_log ORDER BY id').all().map(x=>x.actor_id),['alice','bob']);
  } finally { db.close(); }
});
