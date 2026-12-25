import { createInterface } from 'node:readline';
import { runPython } from './python.mjs';

const normalize = text => text.trim().toLowerCase().replaceAll('ё', 'е');
const redact = text => text.replace(/\S+@\S+|https?:\/\/\S+|\+?\d[\d ().-]{5,}\d/gi, ' ').trim();

export function rank(profiles, id, excluded) {
  const me = profiles.get(id);
  if (!me) return [];
  // Only use category when there are no declared interests or recognized tags.
  const coldStart = me.category && !me.interests.length && !me.tags.length && !me.pending;
  const matches = [];
  for (const [candidateId, peer] of profiles) {
    if (candidateId === id || excluded.has(candidateId)) continue;
    if (coldStart && peer.category === me.category) {
      matches.push({ candidateId, score: 0, reasonCode: 'same_category', reason: 'Та же категория · ' + me.category });
      continue;
    }
    const common = peer.interests.filter(t => me.interests.some(m => normalize(m) === normalize(t)));
    const tags = peer.tags.filter(t => me.tags.includes(t));
    const topics = peer.topics.filter(t => me.topics.includes(t));
    if (!common.length && !topics.length) continue;
    const score = 4 * common.length + 2 * tags.length + Math.min(2, topics.length);
    matches.push({
      candidateId, score,
      reasonCode: common.length ? 'common_interest' : 'related_topic',
      reason: common.length ? 'Общий интерес · ' + common[0] : 'Близкая тема · ' + topics[0],
    });
  }
  return matches.sort((a, b) => b.score - a.score || a.candidateId.localeCompare(b.candidateId)).slice(0, 5);
}

export function createRecommendations(db, onChange = () => {}, source = null) {
  const active = db?.prepare(`SELECT p.user_id,p.category,p.interests_json,p.about FROM profiles p
    JOIN users u ON p.user_id=u.id WHERE p.completed=1 AND u.account_status='active'`);
  const booked = db?.prepare(`SELECT CASE WHEN requester_id=? THEN recipient_id ELSE requester_id END AS peer
    FROM meetings WHERE (requester_id=? OR recipient_id=?) AND status IN ('pending','confirmed') AND starts_at>?`);
  const enabled = process.env.SIRIUS_AI === 'true';
  let profiles = new Map();
  let state = enabled ? 'loading' : 'disabled';
  let worker, timer, batch;

  // Only one outstanding batch. Replaced or deleted profiles cannot receive stale results.
  function pump() {
    if (state !== 'ready' || batch) return;
    const pending = [];
    for (const profile of profiles.values()) {
      if (profile.pending) pending.push(profile);
      if (pending.length === 8) break;
    }
    if (!pending.length) return;
    batch = pending;
    timer = setTimeout(() => worker.kill(), 60000);
    worker.stdin.write(JSON.stringify(batch.map(p => p.text)) + '\n');
  }

  function refresh() {
    const next = new Map();
    for (const row of source ? source() : active.all()) {
      const interests = JSON.parse(row.interests_json).map(t => redact(t).slice(0, 120)).filter(Boolean);
      const text = [...interests, redact(row.about)].filter(Boolean).join('\n').slice(0, 2500);
      const old = profiles.get(row.user_id);
      const entry = old?.text === text ? old : { text, pending: enabled && Boolean(text.trim()), tags: [], topics: [] };
      entry.interests = interests;
      entry.category = row.category;
      next.set(row.user_id, entry);
    }
    profiles = next;
    pump();
  }

  function start() {
    state = 'loading';
    worker = runPython('ai/worker.py', { HF_HUB_OFFLINE: '1', TOKENIZERS_PARALLELISM: 'false' });
    timer = setTimeout(() => worker.kill(), 120000);
    worker.stderr.resume();
    worker.on('error', () => worker.kill());
    worker.stdin.on('error', () => worker.kill());
    worker.once('close', () => {
      clearTimeout(timer);
      batch = null;
      state = 'unavailable';
      onChange();
      console.warn('SiriusAI unavailable. Using shared interests. Retrying in 60 seconds.');
      setTimeout(start, 60000).unref();
    });
    createInterface({ input: worker.stdout }).on('line', line => {
      clearTimeout(timer);
      try {
        const data = JSON.parse(line);
        if (state === 'loading' && data.ready) {
          state = 'ready';
          console.log('SiriusAI loaded.');
        } else {
          if (!batch || data.length !== batch.length) throw new Error('Invalid batch');
          batch.forEach((p, i) => {
            p.tags = data[i].tags;
            p.topics = data[i].topics;
            p.pending = false;
          });
          batch = null;
        }
        pump();
        if (!batch) onChange();
      } catch {
        worker.kill();
      }
    });
  }

  refresh();
  if (enabled) start();
  return {
    refresh,
    status: () => state === 'ready' && batch ? 'indexing' : state,
    forUser(id, omit) {
      if (!source) refresh();
      const excluded = omit ?? new Set(booked.all(id, id, id, new Date().toISOString()).map(r => r.peer));
      return { model: this.status(), recommendations: rank(profiles, id, excluded) };
    },
    close() { worker?.kill(); },
  };
}
