const text = value => typeof value === 'string' ? value.trim() : '';
const key = name => name.normalize('NFC').toLowerCase().replaceAll('ё','е')
  .replace(/[\s.]+/g,' ').trim().split(' ').sort().join(' ');

function sessionSpeakers(row) {
  const list = Array.isArray(row.speakers) ? [...row.speakers] : [];
  for (const talk of Array.isArray(row.talks) ? row.talks : []) {
    if (Array.isArray(talk?.speakers)) list.push(...talk.speakers);
  }
  if (!list.length && row.speaker) list.push(row.speaker);
  const result = new Map();
  for (const speaker of list) {
    const name = typeof speaker === 'string' ? text(speaker) : text(speaker?.name ?? speaker?.fullName ?? speaker?.full_name);
    if (!name) continue;
    const entry = result.get(name) || {name};
    const role = text(speaker.role);
    const position = text(speaker.position ?? speaker.positionStatus ?? speaker.position_status ?? speaker.job_title ?? speaker.jobTitle);
    const affiliation = text(speaker.affiliation ?? speaker.organization);
    if (role && !entry.role) entry.role = role;
    if (position && !entry.position) entry.position = position;
    if (affiliation && !entry.affiliation) entry.affiliation = affiliation;
    result.set(name,entry);
  }
  return Array.from(result.values());
}

export function publishedSessions(payload, allowUnlabelled = false) {
  return payload.filter(row => {
    if (!row) return false;
    const status = row.label || row.status;
    return status === 'PUBLISHED' || /^ADAPTED\d{4}$/.test(status) || (allowUnlabelled && !status);
  }).map(row => {
    const details = sessionSpeakers(row);
    return {
      id: String(row.id ?? '').trim(), title: text(row.title),
      date: text(row.date), startTime: text(row.startTime ?? row.start_time),
      endTime: text(row.endTime ?? row.end_time), room: String(row.room ?? '').trim(),
      description: text(row.description), speakers: details.map(s=>s.name),
      speaker: text(row.speaker),
      ...(details.some(s=>s.role || s.position || s.affiliation) ? {speakerDetails:details} : {})
    };
  }).filter(row => row.id && row.title && /^\d{4}-\d{2}-\d{2}$/.test(row.date));
}

// The panel's IDs belong to a different system. Never infer a chat from a
// surname, initials, a partial match, or an ambiguous full name.
const indexes = new WeakMap();
export function withSpeakers(sessions, profiles, viewer, blocked = new Set()) {
  let names = indexes.get(profiles);
  if (!names) {
    names = new Map();
    for (const p of profiles) {
      const name = key(p.full_name);
      if (!name.includes(' ') || name.split(' ').some(part => part.length < 2)) continue;
      names.set(name,names.has(name) ? null : p);
    }
    indexes.set(profiles,names);
  }
  return sessions.map(session => {
    const details = session.speakerDetails || session.speakers.map(name=>({name}));
    const speakers = details.map(s => {
      const p = names.get(key(s.name));
      if (!p || p.user_id === viewer || blocked.has(p.user_id)) return s;
      return {...s, userId:p.user_id, organization:p.organization, hasAvatar:!!p.has_avatar,
        position:s.position || p.position_status, affiliation:s.affiliation || p.organization};
    });
    return session.speakerDetails || speakers.some(s=>s.userId) ? {...session,speakerDetails:speakers} : session;
  });
}

export function startMillis(session) {
  const m = /^([01]?\d|2[0-3]):([0-5]\d)(?::([0-5]\d))?$/.exec(session.startTime);
  if (!m) return null;
  const time = Date.parse(session.date+'T'+m[1].padStart(2,'0')+':'+m[2]+':'+(m[3]||'00')+'+03:00');
  return Number.isFinite(time) ? time : null;
}

export function scheduleProgram({hasFavorites,refresh,deliver}) {
  // Refreshing the external timetable must not hold up delivery from the
  // last good schedule if the panel is temporarily unavailable.
  let refreshing = false, sending = false;
  async function sync() {
    if (refreshing) return;
    refreshing = true;
    try { if (await hasFavorites()) await refresh(); }
    catch { console.error('Program schedule refresh failed'); }
    finally { refreshing = false; }
  }
  async function tick() {
    if (sending) return;
    sending = true;
    try { await deliver(Date.now()); }
    catch { console.error('Program reminder delivery failed'); }
    finally { sending = false; }
  }
  void sync().then(tick);
  setInterval(sync, 30000).unref();
  setInterval(tick, 5000).unref();
}
