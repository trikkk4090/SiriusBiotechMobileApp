import { randomBytes } from 'node:crypto';
import { readFileSync } from 'node:fs';

// Local test inbox only. No SMTP credentials or relay.
export function demoMailer(demo = true) {
  const inbox = process.env.SIRIUS_DEMO_MAILPIT || 'http://mailpit:8025';
  if (!/^http:\/\/(mailpit|127\.0\.0\.1):\d+$/.test(inbox)) throw new Error('Expected local Mailpit');
  return {
    configured: true,
    async send(recipient, purpose, code) {
      const task = purpose === 'verify' ? 'входа' : purpose === 'delete' ? 'удаления аккаунта' : 'сброса пароля';
      const response = await fetch(inbox + '/api/v1/send', {
        method: 'POST', redirect: 'error', signal: AbortSignal.timeout(5000),
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          From: { Name: demo ? 'Sirius Демо' : 'Sirius Biotech', Email: 'forum@example.test' },
          To: [{ Email: recipient }], Subject: 'Код ' + task,
          Text: 'Код ' + task + ' в Sirius Biotech: ' + code + '\n\nДействует 10 минут.',
        }),
      });
      await response.body?.cancel();
      if (!response.ok) throw new Error('Mailpit rejected message');
    },
  };
}

export function prepareStand(db, hashPassword) {
  db.exec('BEGIN IMMEDIATE');
  try {
    db.exec('CREATE TABLE IF NOT EXISTS demo_state (id INTEGER PRIMARY KEY CHECK(id=1), pepper TEXT NOT NULL)');
    let state = db.prepare('SELECT pepper FROM demo_state WHERE id=1').get();
    if (!state) {
      if (db.prepare('SELECT 1 FROM users UNION ALL SELECT 1 FROM local_content LIMIT 1').get()) {
        throw new Error('Demo requires its own empty database');
      }
      state = { pepper: randomBytes(32).toString('hex') };
      db.prepare('INSERT INTO demo_state VALUES(1, ?)').run(state.pepper);
      seed(db, hashPassword);
    }
    db.exec('COMMIT');
    return state.pepper;
  } catch (error) {
    db.exec('ROLLBACK');
    throw error;
  }
}

function seed(db, hashPassword) {
  const now = new Date().toISOString();
  const date = new Date(Date.now() + 3 * 3600000).toISOString().slice(0, 10);
  const profiles = JSON.parse(readFileSync(new URL('../fixtures/recommendation-profiles.json', import.meta.url)));
  const user = db.prepare(`INSERT INTO users(id,email,password_salt,password_hash,email_verified_at,created_at,updated_at)
    VALUES (?,?,?,?,?,?,?)`);
  const profile = db.prepare(`INSERT INTO profiles(user_id,full_name,organization,position_status,category,
    interests_json,about,completed,updated_at) VALUES (?,?,?,?,?,?,?,1,?)`);
  for (const p of profiles) {
    const id = randomBytes(16).toString('hex');
    const { salt, hash } = hashPassword('SiriusDemo2026');
    user.run(id, p.key + '@example.test', salt, hash, now, now, now);
    profile.run(id, p.fullName, p.organization, p.positionStatus, p.category, JSON.stringify(p.interests), p.about, now);
  }
  const insert = db.prepare('INSERT INTO local_content(kind,id,payload_json,updated_at) VALUES (?,?,?,?)');
  function publish(kind, row) {
    insert.run(kind, row.id, JSON.stringify({ date, label: 'PUBLISHED', ...row }), now);
  }
  publish('posts', { id: 'welcome', title: 'Открыта регистрация на саммит', room: 'Атриум',
    description: 'Получите бейдж у стойки регистрации. Во вкладке «Люди» можно познакомиться с участниками и назначить встречу.' });
  publish('posts', { id: 'discussion', title: 'Встреча с экспертами по анализу данных',
    description: 'Подготовьте вопросы к открытой дискуссии. Начало в 14:00 в зале 2.' });
  publish('sessions', { id: 'opening', title: 'Открытие саммита', room: 'Большой зал',
    startTime: '10:00', endTime: '10:30', description: 'Приветствие организаторов и обзор программы.' });
  publish('sessions', { id: 'data', title: 'Машинное обучение в биотехнологиях', room: 'Зал 2',
    startTime: '14:00', endTime: '15:00', speakers: ['Лиза Лапина'], description: 'Открытая дискуссия с экспертами.' });
}

const assets = new Map([
  ['/', ['index.html', 'text/html']],
  ['/admin', ['index.html', 'text/html']],
  ['/admin.css', ['admin.css', 'text/css']],
  ['/admin.js', ['admin.js', 'text/javascript']],
]);

export function serveAdmin(req, res, path) {
  if (!/^(localhost|127\.0\.0\.1|\[::1\])(:\d+)?$/i.test(req.headers.host || '')) {
    res.writeHead(403).end();
    return true;
  }
  if (req.method !== 'GET' || !assets.has(path)) return false;
  const [file, type] = assets.get(path);
  const content = readFileSync(new URL(file, import.meta.url));
  res.writeHead(200, {
    'Content-Type': type + '; charset=utf-8', 'Cache-Control': 'no-store',
    'Content-Security-Policy': "default-src 'self'; frame-ancestors 'none'; base-uri 'none'; form-action 'self'",
    'X-Content-Type-Options': 'nosniff',
  }).end(content);
  return true;
}
