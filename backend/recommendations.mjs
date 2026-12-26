import { createInterface } from 'node:readline';
import { runPython } from './python.mjs';

const normalize = text => text.trim().toLowerCase().replaceAll('ё', 'е');
const redact = text => text.replace(/\S+@\S+|https?:\/\/\S+|\+?\d[\d ().-]{5,}\d/gi, ' ').trim();

// Preserve exact-interest matching on installations without AI and during recovery.
function fallback(profiles, id, excluded, cold) {
  const me = profiles.get(id);
  if (!me) return [];
  const interests = new Set(me.interests.map(normalize));
  const matches = [];
  for (const [candidateId, peer] of profiles) {
    if (candidateId === id || excluded.has(candidateId)) continue;
    if (cold && me.category && peer.category === me.category) {
      matches.push({ candidateId, score: 0, reasonCode: 'same_category', reason: 'Та же категория · ' + me.category });
      if (matches.length === 5) break;
    } else if (interests.size) {
      const common = peer.interests.filter(t => interests.has(normalize(t)));
      if (common.length) matches.push({ candidateId, score: 4 * common.length,
        reasonCode: 'common_interest', reason: 'Общий интерес · ' + common[0] });
    }
  }
  return matches.sort((a, b) => b.score - a.score).slice(0, 5);
}

export function createRecommendations(db, onChange = () => {}, source = null) {
  const active = db?.prepare('SELECT p.user_id,p.category,p.interests_json,p.about FROM profiles p ' +
    "JOIN users u ON p.user_id=u.id WHERE p.completed=1 AND u.account_status='active'");
  const booked = db?.prepare('SELECT CASE WHEN requester_id=? THEN recipient_id ELSE requester_id END AS peer ' +
    "FROM meetings WHERE (requester_id=? OR recipient_id=?) AND status IN ('pending','confirmed') AND starts_at>?");
  const enabled = process.env.SIRIUS_AI === 'true';
  let profiles = new Map(), indexed = new Map(), pending, published;
  let state = enabled ? 'loading' : 'disabled';
  let worker, timer, restart, closed = false;
  const stats = { snapshots: 0, inferred: 0 };

  function watchdog(ms = 60000) {
    clearTimeout(timer);
    timer = setTimeout(() => worker.kill(), ms);
  }

  // Only DB notifications and worker startup/completion can enqueue work. Keep one
  // snapshot in flight and discard its results if any input changes in the meantime.
  function pump() {
    if (closed || state !== 'ready' || pending || published) return;
    const inputs = [];
    for (const [id, row] of profiles) {
      const previous = indexed.get(id);
      inputs.push(previous?.key === row.key ? previous.slot : [row.interests, row.about]);
    }
    pending = { profiles, ids: [...profiles.keys()], rows: [] };
    stats.snapshots++;
    watchdog();
    worker.stdin.write(JSON.stringify(inputs) + '\n');
  }

  function refresh() {
    const next = new Map();
    const rows = [...(source ? source() : active.all())].sort((a,b) => a.user_id.localeCompare(b.user_id));
    let changed = rows.length !== profiles.size;
    for (const row of rows) {
      const interests = JSON.parse(row.interests_json).map(t => redact(t).slice(0, 120)).filter(Boolean);
      const about = redact(row.about).slice(0, 2500);
      const key = JSON.stringify([interests, about]);
      const old = profiles.get(row.user_id);
      if (!old || old.key !== key) changed = true;
      else old.category = row.category;
      next.set(row.user_id, { slot: next.size, interests, about, key, category: row.category });
    }
    if (!changed) return;
    profiles = next;
    published = null;
    pump();
  }

  function accept(data) {
    clearTimeout(timer);
    if (state === 'loading' && data.ready) {
      state = 'ready';
      console.log('SiriusAI loaded.');
    } else if (!pending) {
      throw Error('Unexpected model output');
    } else if (Number.isInteger(data.indexed)) {
      stats.inferred += data.indexed;
      return watchdog();
    } else if (Array.isArray(data.ranked)) {
      // Store compact triples of candidate slot, score and explanation index.
      if (data.ranked.length % 3 || pending.rows.length >= pending.ids.length) throw Error('Invalid ranking');
      pending.rows.push({ cold: data.cold, ranked: Uint32Array.from(data.ranked) });
      return watchdog();
    } else {
      if (!Array.isArray(data.reasons) || pending.rows.length !== pending.ids.length) throw Error('Incomplete ranking');
      indexed = pending.profiles;
      if (profiles === indexed) published = { ...pending, reasons: data.reasons };
      pending = null;
    }
    pump();
    if (!pending) onChange();
  }

  function start() {
    state = 'loading';
    worker = runPython('ai/worker.py', { HF_HUB_OFFLINE: '1', TOKENIZERS_PARALLELISM: 'false' });
    watchdog(120000);
    worker.stderr.resume();
    worker.on('error', () => worker.kill());
    worker.stdin.on('error', () => worker.kill());
    worker.once('close', () => {
      clearTimeout(timer);
      if (closed) return;
      pending = published = null;
      indexed = new Map();
      state = 'unavailable';
      onChange();
      console.warn('SiriusAI unavailable. Using shared interests. Retrying in 60 seconds.');
      restart = setTimeout(start, 60000).unref();
    });
    createInterface({ input: worker.stdout }).on('line', line => {
      if (closed) return;
      try { accept(JSON.parse(line)); }
      catch { worker.kill(); }
    });
  }

  function read(id, excluded) {
    const me = profiles.get(id);
    if (!me) return [];
    const row = published?.rows[me.slot];
    if (!row || row.cold) return fallback(profiles, id, excluded, row?.cold ?? !me.interests.length);
    const result = [];
    for (let i = 0; i < row.ranked.length && result.length < 5; i += 3) {
      const candidateId = published.ids[row.ranked[i]];
      if (!candidateId || candidateId === id || excluded.has(candidateId)) continue;
      const [reasonCode, reason] = published.reasons[row.ranked[i + 2]];
      result.push({ candidateId, score: row.ranked[i + 1], reasonCode, reason });
    }
    return result;
  }

  refresh();
  if (enabled) start();
  return {
    refresh,
    status: () => pending ? 'indexing' : state,
    diagnostics: () => ({ ...stats }),
    forUser(id, omit) {
      const excluded = omit ?? new Set(booked.all(id, id, id, new Date().toISOString()).map(r => r.peer));
      return { model: this.status(), recommendations: read(id, excluded) };
    },
    close() { closed = true; clearTimeout(timer); clearTimeout(restart); worker?.kill(); },
  };
}
