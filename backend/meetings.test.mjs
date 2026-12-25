import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { scryptSync, createHash, randomUUID } from 'node:crypto';
import { once } from 'node:events';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import test from 'node:test';

test('meeting requests reserve a table and both participants until declined or cancelled', { timeout: 20_000 }, async t => {
  const dir = mkdtempSync(join(tmpdir(), 'sirius-meetings-'));
  const path = join(dir, 'test.sqlite');
  const date = new Intl.DateTimeFormat('sv-SE', { timeZone: 'Europe/Moscow' }).format(Date.now() + 86_400_000);
  let server;
  async function stop() {
    if (server?.exitCode === null && server.signalCode === null) {
      const closed = once(server, 'close');
      server.kill();
      await closed;
    }
  }
  t.after(async () => {
    await stop();
    rmSync(dir, { recursive: true, force: true });
  });
  async function start() {
    server = spawn(process.execPath, ['server.mjs'], {
      cwd: import.meta.dirname, windowsHide: true,
      env: { ALLOW_ANY_EMAIL: 'true', NODE_ENV: 'test', HOST: '127.0.0.1', PORT: '0', SIRIUS_DB_PATH: path, SIRIUS_MEETING_DATES: date, SIRIUS_MEETING_TABLES: '04,12' },
    });
    const [line] = await once(server.stdout, 'data');
    const port = line.toString().match(/http:\/\/localhost:(\d+)/)[1];
    return `http://127.0.0.1:${port}/api/v1`;
  }
  let base = await start();
  const users = ['a', 'b', 'c', 'd', 'e'].map(token => ({ token, id: token.repeat(32) }));
  const [alice, bob, carol, dave, incomplete] = users;
  const db = new DatabaseSync(path);
  try {
    for (const { id, token } of users) {
      db.prepare("INSERT INTO users VALUES(?,?,'','','','active','','')").run(id, token + '@example.test');
      db.prepare("INSERT INTO profiles(user_id,full_name,completed,updated_at) VALUES(?,?,?,'')").run(id, token, Number(id !== incomplete.id));
      db.prepare("INSERT INTO sessions VALUES(?,?,?,'')").run(createHash('sha256').update(token).digest('hex'), id, Date.now() + 60_000);
    }
  } finally { db.close(); }

  const api = (path, user, method = 'GET', body) => fetch(base + path, {
    method,
    headers: {
      ...(user ? { Authorization: `Bearer ${user.token}` } : {}),
      ...(body ? { 'Content-Type': 'application/json' } : {}),
    },
    body: body && JSON.stringify(body),
  });
  const available = (from, to) => api(`/meetings/availability?peerId=${to.id}`, from);
  const list = async user => (await (await api('/meetings', user)).json()).meetings;
  const book = (user, body) => api('/meetings', user, 'POST', body);
  const change = (user, id, action) => api(`/meetings/${id}/${action}`, user, 'POST');
  const forPeer = (peer, startsAt, tableId = '04') => ({
    peerId: peer.id, startsAt, tableId, topic: '  Совместный проект  ', clientId: randomUUID(),
  });
  const slots = async (from, to) => (await (await available(from, to)).json()).slots;

  assert.equal((await api('/meetings')).status, 401);
  assert.equal((await available(alice, alice)).status, 404);
  assert.equal((await available(alice, incomplete)).status, 404);
  assert.equal((await available(incomplete, alice)).status, 403);
  const availability = await (await available(alice, bob)).json();
  assert.equal(availability.durationMinutes, 30);
  assert.equal(availability.slots.length, 20);
  const [slot, next] = availability.slots;
  assert.equal(slot.startsAt, `${date}T06:00:00.000Z`);
  assert.equal(availability.slots.at(-1).startsAt, `${date}T15:30:00.000Z`);
  assert.deepEqual(slot.tables, ['04', '12']);
  assert.equal((await book(alice, forPeer(bob, slot.startsAt, '18'))).status, 409);
  assert.equal((await book(alice, forPeer(bob, `${date}T07:15:00.000Z`))).status, 409);

  const pairs = [[alice, bob], [carol, dave]].map(([from, to]) => ({
    from, to, body: forPeer(to, slot.startsAt),
  }));
  const responses = await Promise.all(pairs.map(({ from, body }) => book(from, body)));
  assert.deepEqual(responses.map(response => response.status).sort(), [201, 409]);
  const winner = responses.findIndex(response => response.status === 201);
  const { from, to, body } = pairs[winner];
  const other = pairs[1 - winner];
  const contacts = async viewer => (await api(`/participants/${to.id}/contacts`, viewer)).json();
  const visibility = { emailVisibility: 'everyone', phoneVisibility: 'meeting' };
  assert.equal((await api('/users/me/contact-visibility', to, 'PUT', visibility)).status, 200);
  assert.equal((await api('/users/me/contact-visibility', to, 'PUT', { ...visibility, phoneVisibility: 'invalid' })).status, 400);
  const profile = { fullName: 'Test User', organization: 'QA', positionStatus: 'Test', category: 'Студент', phone: '5550101' };
  const email = to.token + '@example.test';
  assert.deepEqual(await contacts(from), { email });
  assert.equal((await responses[1 - winner].json()).error.code, 'MEETING_TABLE_BUSY');
  const { meeting } = await responses[winner].json();
  assert.equal(meeting.status, 'pending');
  assert.equal(meeting.topic, 'Совместный проект');
  assert.equal(meeting.peer.id, to.id);
  assert.equal(meeting.outgoing, true);
  assert.deepEqual(await list(other.from), []);
  assert.equal((await list(to))[0].outgoing, false);
  assert.equal((await list(to))[0].peer.id, from.id);
  for (const [sender, recipient] of [[from, to], [to, from]]) {
    const duplicate = await book(sender, forPeer(recipient, next.startsAt));
    assert.equal(duplicate.status, 200);
    const returned = (await duplicate.json()).meeting;
    assert.equal(returned.id, meeting.id);
    assert.equal(returned.outgoing, sender === from);
    assert.equal((await (await available(sender, recipient)).json()).pendingMeeting.id, meeting.id);
  }
  assert.equal((await list(to)).length, 1);
  assert.deepEqual((await slots(from, to))[0], next);
  assert.deepEqual((await slots(other.from, other.to))[0].tables, ['12']);
  assert.equal((await slots(to, other.from))[0].startsAt, next.startsAt);
  const busy = await book(other.from, forPeer(from, slot.startsAt, '12'));
  assert.equal(busy.status, 409);
  assert.equal((await busy.json()).error.code, 'MEETING_PARTICIPANT_BUSY');
  const retry = await book(from, body);
  assert.equal(retry.status, 200);
  assert.deepEqual((await retry.json()).meeting, meeting);
  assert.equal((await api('/users/me/profile', to, 'PUT', profile)).status, 200);
  assert.deepEqual(await contacts(from), { email });
  assert.equal((await book(from, { ...body, topic: 'Другая тема' })).status, 409);
  assert.equal((await change(other.from, meeting.id, 'accept')).status, 404);
  assert.equal((await change(from, meeting.id, 'accept')).status, 403);
  assert.equal((await change(to, meeting.id, 'cancel')).status, 403);
  assert.equal((await change(to, meeting.id, 'accept')).status, 200);
  assert.equal((await change(to, meeting.id, 'accept')).status, 200);

  await stop();
  base = await start();
  assert.equal((await list(from))[0].status, 'confirmed');
  const saved = (await (await api('/users/me', to)).json()).user.profile;
  assert.equal(saved.emailVisibility, 'everyone');
  assert.equal(saved.phoneVisibility, 'meeting');
  assert.deepEqual(await contacts(from), { email, phone: profile.phone });
  assert.deepEqual(await contacts(other.from), { email });
  assert.equal((await change(to, meeting.id, 'cancel')).status, 200);
  assert.deepEqual(await contacts(from), { email });
  assert.equal((await api('/users/me/contact-visibility', to, 'PUT', { emailVisibility: 'nobody', phoneVisibility: 'everyone' })).status, 200);
  assert.deepEqual(await contacts(from), { phone: profile.phone });
  assert.equal((await change(to, meeting.id, 'cancel')).status, 200);
  assert.equal((await change(to, meeting.id, 'accept')).status, 409);
  assert.equal((await list(from))[0].status, 'cancelled');

  const rebook = await book(other.from, other.body);
  assert.equal(rebook.status, 201);
  const { meeting: declined } = await rebook.json();
  assert.equal((await change(other.to, declined.id, 'decline')).status, 200);
  assert.equal((await list(other.from))[0].status, 'declined');

  const withdrawal = await book(from, forPeer(to, slot.startsAt));
  assert.equal(withdrawal.status, 201);
  assert.equal((await change(from, (await withdrawal.json()).meeting.id, 'cancel')).status, 200);
  assert.deepEqual((await slots(other.from, other.to))[0].tables, ['04', '12']);

  const deletion = await book(from, forPeer(to, slot.startsAt));
  assert.equal(deletion.status, 201);
  const passwordDb = new DatabaseSync(path);
  passwordDb.prepare("UPDATE users SET password_salt='test',password_hash=? WHERE id=?").run(scryptSync('test-password', 'test', 64).toString('hex'), from.id);
  passwordDb.close();
  assert.equal((await api('/users/me/delete', from, 'POST')).status, 403);
  assert.equal((await api('/users/me/delete', from, 'POST', { password: 'wrong' })).status, 403);
  assert.equal((await list(to)).at(-1).status, 'pending');
  assert.equal((await api('/users/me/delete', from, 'POST', { password: 'test-password' })).status, 200);
  assert.equal((await list(to)).at(-1).status, 'cancelled');
  assert.deepEqual((await slots(other.from, other.to))[0].tables, ['04', '12']);
});
