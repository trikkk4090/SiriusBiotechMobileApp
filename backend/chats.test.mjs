import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { createHash, randomUUID } from 'node:crypto';
import { once } from 'node:events';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import test from 'node:test';

test('private chat history persists, paginates, and can be retrieved only by its participants', { timeout: 20000 }, async t => {
  const dir = mkdtempSync(join(tmpdir(), 'sirius-chats-'));
  const path = join(dir, 'test.sqlite');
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
      env: { SIRIUS_MEDIA_USER_BYTES: '100', SIRIUS_MEDIA_FORUM_BYTES: '125', SystemRoot: process.env.SystemRoot, PATH: process.env.PATH, ALLOW_ANY_EMAIL: 'true', NODE_ENV: 'test', HOST: '127.0.0.1', PORT: '0', SIRIUS_DB_PATH: path },
    });
    const [line] = await once(server.stdout, 'data');
    const port = line.toString().match(/http:\/\/localhost:(\d+)/)[1];
    return `http://127.0.0.1:${port}/api/v1/chats`;
  }
  let base = await start();
  const db = new DatabaseSync(path);
  const users = ['a', 'b', 'c', 'd'].map(token => ({ token, id: token.repeat(32) }));
  const [alice, bob, carol, incomplete] = users;
  try {
    for (const { id, token } of users) {
      db.prepare("INSERT INTO users VALUES(?,?,'','','','active','','')").run(id, token + '@example.test');
      db.prepare("INSERT INTO profiles(user_id,full_name,completed,updated_at) VALUES(?,?,?,'')").run(id, token, Number(id !== incomplete.id));
      db.prepare("INSERT INTO sessions VALUES(?,?,?,'')").run(createHash('sha256').update(token).digest('hex'), id, Date.now() + 60000);
    }
  } finally { db.close(); }

  const headers = user => ({ Authorization: `Bearer ${user.token}` });
  const send = (from, to, text, clientId = randomUUID()) => fetch(`${base}/${to.id}/messages`, {
    method: 'POST', headers: { ...headers(from), 'Content-Type': 'application/json' },
    body: JSON.stringify({ text, clientId }),
  });
  const read = (user, after = 0) => fetch(`${base}/messages?after=${after}`, { headers: headers(user) });
  assert.equal((await fetch(`${base}/messages`)).status, 401);
  assert.equal((await read(alice, -1)).status, 400);
  assert.equal((await send(alice, alice, 'hello')).status, 404);
  assert.equal((await send(alice, incomplete, 'hello')).status, 404);
  assert.equal((await read(incomplete)).status, 403);
  assert.equal((await send(incomplete, alice, 'hello')).status, 403);
  assert.equal((await send(alice, bob, '  ')).status, 400);
  assert.equal((await send(alice, bob, 'x'.repeat(4001))).status, 400);

  const clientId = randomUUID();
  const first = await send(alice, bob, '  Привет!  ', clientId);
  assert.equal(first.status, 201);
  const { message } = await first.json();
  assert.equal(message.text, 'Привет!');
  assert.equal(message.peer.id, bob.id);
  const retry = await send(alice, bob, 'Привет!', clientId);
  assert.equal(retry.status, 200);
  assert.deepEqual((await retry.json()).message, message);
  const push = async user => (await fetch(new URL('/api/v1/push?after=0&wait=0',base), { headers:headers(user) })).json();
  assert.deepEqual((await push(alice)).events, []);
  assert.deepEqual((await push(bob)).events, [{id:1,action:'message'}]);
  assert.deepEqual((await push(carol)).events, []);
  const notices = new URL('/api/v1/notices',base);
  const count = async user => (await (await fetch(notices+'?count=1',{headers:headers(user)})).json()).unread;
  assert.equal(await count(alice),0);
  assert.equal(await count(bob),1);
  const noticePage = await (await fetch(notices,{headers:headers(bob)})).json();
  assert.equal(noticePage.notices[0].peerId,alice.id);
  const marked = await fetch(notices,{method:'PUT',headers:headers(bob),body:JSON.stringify({through:noticePage.notices[0].id})});
  assert.equal(marked.status,200);
  assert.equal(await count(bob),0);
  assert.equal((await send(alice, carol, 'Привет!', clientId)).status, 409);

  const replyResponse = await send(bob, alice, 'Ответ');
  assert.equal(replyResponse.status, 201);
  const reply = (await replyResponse.json()).message;
  assert.equal((await send(carol, bob, 'Отдельный чат')).status, 201);
  for (let index = 0; index < 100; index++) {
    assert.equal((await send(alice, bob, String(index))).status, 201);
  }
  const page = await (await read(alice)).json();
  assert.equal(page.hasMore, true);
  assert.equal(page.messages.length, 100);
  assert.deepEqual(page.messages.slice(0, 2).map(row => [row.id, row.senderId, row.peer.id]), [
    [message.id, alice.id, bob.id], [reply.id, bob.id, bob.id],
  ]);
  const next = await (await read(alice, page.messages.at(-1).id)).json();
  assert.equal(next.hasMore, false);
  assert.deepEqual(next.messages.map(row => row.text), ['98', '99']);
  const received = await (await read(bob)).json();
  assert.equal(received.messages[0].peer.id, alice.id);
  assert.equal(received.messages[0].senderId, alice.id);
  assert.deepEqual((await (await read(carol)).json()).messages.map(row => row.text), ['Отдельный чат']);

  await stop();
  base = await start();
  assert.deepEqual(await (await read(alice, page.messages.at(-1).id)).json(), next);

  const mediaId = randomUUID();
  const image = Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+b2kcAAAAASUVORK5CYII=', 'base64');
  const upload = (from, data, type = 'image/png', id = mediaId) =>
    fetch(`${base}/${bob.id}/messages/media?clientId=${id}`, {
      method: 'POST', headers: { ...headers(from), 'Content-Type': type }, body: data,
    });
  const download = (user, id) => fetch(`${base}/media/${id}`, { headers: user ? headers(user) : {} });
  assert.equal((await upload(incomplete, image)).status, 403);
  assert.equal((await upload(alice, image, 'text/html')).status, 415);
  assert.equal((await upload(alice, Buffer.alloc(0))).status, 400);
  assert.equal((await upload(alice, Buffer.alloc(10_000_001), 'video/mp4')).status, 413);

  assert.equal((await upload(alice, image, 'image/jpeg')).status, 415);
  assert.equal((await upload(alice, image.subarray(0, 30))).status, 415);
  assert.equal((await upload(alice, Buffer.from('invalid media'), 'video/mp4')).status, 415);
  const uploads = await Promise.all([upload(alice, image), upload(alice, image)]);
  assert.deepEqual(uploads.map(item => item.status).sort(), [200, 201]);
  const uploadResponse = uploads.find(item => item.status === 201);
  assert.equal((await upload(alice, image, 'image/png', randomUUID())).status, 413);
  assert.equal((await upload(carol, image, 'image/png', randomUUID())).status, 413);
  const attachment = (await uploadResponse.json()).message;
  assert.equal(attachment.mediaType, 'image/png');
  assert.equal(attachment.text, '');
  assert.equal((await upload(alice, image)).status, 200);
  assert.equal((await upload(alice, Buffer.concat([image, Buffer.from([0])]))).status, 409);
  assert.equal((await send(alice, bob, 'Текст', mediaId)).status, 409);
  assert.equal((await download(null, attachment.id)).status, 401);
  assert.equal((await download(carol, attachment.id)).status, 404);
  assert.equal((await download(bob, message.id)).status, 404);

  await stop();
  base = await start();
  for (const user of [alice, bob]) {
    const synced = await (await read(user, attachment.id - 1)).json();
    assert.equal(synced.messages.length, 1);
    assert.equal(synced.messages[0].mediaType, 'image/png');
    const result = await download(user, attachment.id);
    assert.equal(result.status, 200);
    assert.equal(result.headers.get('content-type'), 'image/png');
    assert.deepEqual(Buffer.from(await result.arrayBuffer()), image);
  }

  const changes = async (user, after) => {
    const result = await fetch(`${base}/changes?after=${after}`, { headers: headers(user) });
    assert.equal(result.status, 200);
    return result.json();
  };
  const edit = (user, target, text, revision = target.revision) => fetch(`${base}/messages/${target.id}`, {
    method: 'PUT',
    headers: { ...headers(user), 'Content-Type': 'application/json' },
    body: JSON.stringify({ text, revision }),
  });
  const remove = (user, target) => fetch(`${base}/messages/${target.id}`, { method: 'DELETE', headers: headers(user) });
  const baseline = (await changes(bob, attachment.revision - 1)).nextAfter;
  assert.equal((await edit(bob, message, 'Чужое сообщение')).status, 404);
  assert.equal((await remove(bob, attachment)).status, 404);
  assert.equal((await edit(alice, message, ' ')).status, 400);

  const editedResponse = await edit(alice, message, 'Исправлено');
  assert.equal(editedResponse.status, 200);
  const edited = (await editedResponse.json()).message;
  assert.equal(edited.text, 'Исправлено');
  assert.ok(edited.editedAt);
  assert.ok(edited.revision > baseline);
  assert.equal((await edit(alice, message, 'Другая версия')).status, 409);
  const repeated = await send(alice, bob, 'Привет!', clientId);
  assert.equal(repeated.status, 200);
  assert.deepEqual((await repeated.json()).message, edited);

  const caption = await edit(alice, attachment, 'Подпись к фото');
  assert.equal(caption.status, 200);
  assert.equal((await caption.json()).message.mediaType, 'image/png');
  const deletion = await remove(alice, attachment);
  assert.equal(deletion.status, 200);
  const tombstone = (await deletion.json()).message;
  assert.equal(tombstone.deleted, true);
  assert.equal(tombstone.text, '');
  assert.equal(tombstone.mediaType, undefined);
  assert.equal((await download(bob, attachment.id)).status, 404);
  assert.equal((await upload(alice, image)).status, 410);
  assert.deepEqual((await (await remove(alice, attachment)).json()).message, tombstone);
  assert.deepEqual((await (await read(bob, attachment.id - 1)).json()).messages, []);

  await stop();
  base = await start();
  const recipientChanges = await changes(bob, baseline);
  assert.deepEqual(recipientChanges.messages.map(row => [row.id, row.text, !!row.deleted]), [
    [message.id, 'Исправлено', false], [attachment.id, '', true],
  ]);
  assert.deepEqual((await changes(carol, baseline)).messages, []);
  assert.deepEqual((await changes(bob, recipientChanges.nextAfter)).messages, []);
});
