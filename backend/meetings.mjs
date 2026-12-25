const slotMinutes = 30;
const slotDuration = slotMinutes * 60_000;
const dayDuration = 24 * 60 * 60_000;
const moscowDate = new Intl.DateTimeFormat('sv-SE', { timeZone: 'Europe/Moscow' });
const userId = /^[a-f0-9]{32}$/;
const requestId = /^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/;
const active = "status IN ('pending', 'confirmed')";

function readDates(value) {
  const dates = [...new Set(value.split(',').map(date => date.trim()))].sort();
  for (const date of dates) {
    const time = Date.parse(date);
    if (!/^\d{4}-\d{2}-\d{2}$/.test(date) || !Number.isFinite(time) ||
        new Date(time).toISOString().slice(0, 10) !== date) {
      throw new Error('SIRIUS_MEETING_DATES must contain dates in YYYY-MM-DD format.');
    }
  }
  return dates;
}

function readTables(value) {
  const tables = value.split(',').map(table => table.trim());
  if (tables.some(table => !/^\d{1,3}$/.test(table) || Number(table) === 0)) {
    throw new Error('SIRIUS_MEETING_TABLES must contain table numbers from 1 to 999.');
  }
  return [...new Set(tables.map(Number))].sort((a, b) => a - b).map(table => String(table).padStart(2, '0'));
}

export function createMeetingService(db, fail) {
  const dates = process.env.SIRIUS_MEETING_DATES ? readDates(process.env.SIRIUS_MEETING_DATES) : null;
  const production = process.env.NODE_ENV === 'production';
  const tables = process.env.SIRIUS_MEETING_TABLES || !production
    ? readTables(process.env.SIRIUS_MEETING_TABLES || '04,07,12,18')
    : [];
  db.exec(`
    CREATE TABLE IF NOT EXISTS meetings (
      id INTEGER PRIMARY KEY,
      requester_id TEXT NOT NULL REFERENCES users(id),
      recipient_id TEXT NOT NULL REFERENCES users(id),
      client_id TEXT NOT NULL,
      starts_at TEXT NOT NULL,
      table_id TEXT NOT NULL,
      topic TEXT NOT NULL,
      status TEXT NOT NULL CHECK(status IN ('pending', 'confirmed', 'declined', 'cancelled')),
      CHECK(requester_id <> recipient_id),
      UNIQUE(requester_id, client_id)
    );
    CREATE UNIQUE INDEX IF NOT EXISTS idx_meetings_active_table ON meetings(starts_at, table_id) WHERE ${active};
    CREATE INDEX IF NOT EXISTS idx_meetings_requester ON meetings(requester_id, starts_at);
    CREATE INDEX IF NOT EXISTS idx_meetings_recipient ON meetings(recipient_id, starts_at);
  `);

  const participant = db.prepare(`SELECT 1 FROM profiles p JOIN users u ON u.id=p.user_id
    WHERE p.user_id=? AND p.completed=1 AND u.account_status='active'`);
  const selectMeetings = `SELECT m.*, p.full_name, p.organization, p.avatar_data IS NOT NULL AS has_avatar
    FROM meetings m LEFT JOIN active_profiles p ON p.user_id=CASE WHEN m.requester_id=? THEN m.recipient_id ELSE m.requester_id END`;
  const findMeeting = db.prepare(`${selectMeetings} WHERE m.id=? AND (m.requester_id=? OR m.recipient_id=?)`);
  const listMeetings = db.prepare(`${selectMeetings} WHERE m.requester_id=? OR m.recipient_id=? ORDER BY m.starts_at, m.id`);
  const findRetry = db.prepare('SELECT * FROM meetings WHERE requester_id=? AND client_id=?');
  const pendingPair = db.prepare(`${selectMeetings}
    WHERE m.status='pending' AND m.starts_at>? AND
      ((m.requester_id=? AND m.recipient_id=?) OR (m.requester_id=? AND m.recipient_id=?))
    ORDER BY m.starts_at,m.id LIMIT 1`);
  const findSlot = db.prepare(`SELECT table_id, requester_id, recipient_id FROM meetings WHERE starts_at=? AND ${active}`);
  const findRange = db.prepare(`SELECT starts_at, table_id, requester_id, recipient_id FROM meetings
    WHERE starts_at BETWEEN ? AND ? AND ${active}`);
  const insert = db.prepare(`INSERT INTO meetings(requester_id, recipient_id, client_id, starts_at, table_id, topic, status)
    VALUES(?,?,?,?,?,?,'pending')`);
  const update = db.prepare('UPDATE meetings SET status=? WHERE id=?');
  const cancelUpcoming = db.prepare(`UPDATE meetings SET status='cancelled'
    WHERE (requester_id=? OR recipient_id=?) AND starts_at>? AND ${active}`);

  function write(operation) {
    db.exec('BEGIN IMMEDIATE');
    try {
      const result = operation();
      db.exec('COMMIT');
      return result;
    } catch (error) {
      db.exec('ROLLBACK');
      throw error;
    }
  }

  function futureSlots(now) {
    if (!tables.length) return [];
    const availableDates = dates ?? (production ? [] : Array.from({ length: 7 }, (_, index) =>
      moscowDate.format(now + index * dayDuration)));
    return availableDates.flatMap(date => {
      const opening = Date.parse(`${date}T09:00:00+03:00`);
      return Array.from({ length: 20 }, (_, index) => opening + index * slotDuration)
        .filter(time => time > now)
        .map(time => new Date(time).toISOString());
    });
  }

  function checkParticipants(id, peerId) {
    if (!participant.get(id)) fail(403, 'PROFILE_REQUIRED', 'Заполните анкету, чтобы назначить встречу.');
    if (!userId.test(peerId) || id === peerId || !participant.get(peerId)) {
      fail(404, 'MEETING_PEER_NOT_FOUND', 'Участник недоступен для встречи.');
    }
  }

  function participantBusy(rows, id, peerId) {
    return rows.some(row => [row.requester_id, row.recipient_id].some(person => person === id || person === peerId));
  }

  function pendingMeeting(id, peerId) {
    const now = new Date().toISOString();
    const row = pendingPair.get(id, now, id, peerId, peerId, id);
    return row && meeting(row, id, now);
  }

  function meeting(row, id, now = new Date().toISOString()) {
    const outgoing = row.requester_id === id;
    return {
      id: row.id, outgoing, startsAt: row.starts_at, tableId: row.table_id, topic: row.topic,
      status: row.status === 'pending' && row.starts_at <= now ? 'expired' : row.status,
      peer: {
        id: outgoing ? row.recipient_id : row.requester_id,
        fullName: row.full_name || 'Участник недоступен',
        organization: row.organization || '', hasAvatar: Boolean(row.has_avatar),
      },
    };
  }

  return {
    availability(id, peerId) {
      checkParticipants(id, peerId);
      const starts = futureSlots(Date.now());
      const booked = new Map(starts.map(start => [start, []]));
      if (starts.length) {
        for (const row of findRange.iterate(starts[0], starts.at(-1))) booked.get(row.starts_at)?.push(row);
      }
      const slots = starts.flatMap(startsAt => {
        const rows = booked.get(startsAt);
        if (participantBusy(rows, id, peerId)) return [];
        const freeTables = tables.filter(table => !rows.some(row => row.table_id === table));
        return freeTables.length ? [{ startsAt, tables: freeTables }] : [];
      });
      return { slots, durationMinutes: slotMinutes, pendingMeeting: pendingMeeting(id, peerId) };
    },

    list(id) {
      const now = new Date().toISOString();
      return listMeetings.all(id, id, id).map(row => meeting(row, id, now));
    },

    create(id, body) {
      const { peerId, clientId, startsAt, tableId, topic = '' } = body ?? {};
      if (typeof peerId !== 'string' || typeof clientId !== 'string' || !requestId.test(clientId) ||
          typeof startsAt !== 'string' || typeof tableId !== 'string' ||
          typeof topic !== 'string' || topic.trim().length > 160) {
        fail(400, 'INVALID_MEETING', 'Выберите время и стол. Тема встречи может содержать до 160 символов.');
      }
      const cleanTopic = topic.trim();
      return write(() => {
        const existing = findRetry.get(id, clientId);
        if (existing) {
          if (existing.recipient_id !== peerId || existing.starts_at !== startsAt ||
              existing.table_id !== tableId || existing.topic !== cleanTopic) {
            fail(409, 'MEETING_REQUEST_CONFLICT', 'Этот идентификатор уже использован для другой заявки.');
          }
          return { created: false, meeting: meeting(findMeeting.get(id, existing.id, id, id), id) };
        }
        checkParticipants(id, peerId);
        const pending = pendingMeeting(id, peerId);
        if (pending) return { created: false, meeting: pending };
        if (!tables.includes(tableId) || !futureSlots(Date.now()).includes(startsAt)) {
          fail(409, 'MEETING_SLOT_UNAVAILABLE', 'Это время или стол уже недоступны. Выберите другой вариант.');
        }
        const rows = findSlot.all(startsAt);
        if (participantBusy(rows, id, peerId)) {
          fail(409, 'MEETING_PARTICIPANT_BUSY', 'У одного из участников уже есть встреча на это время.');
        }
        if (rows.some(row => row.table_id === tableId)) {
          fail(409, 'MEETING_TABLE_BUSY', 'Этот стол уже забронирован. Выберите другой стол или время.');
        }
        const { lastInsertRowid: newId } = insert.run(id, peerId, clientId, startsAt, tableId, cleanTopic);
        return { created: true, meeting: meeting(findMeeting.get(id, newId, id, id), id) };
      });
    },

    change(id, meetingId, action) {
      return write(() => {
        const row = findMeeting.get(id, meetingId, id, id);
        if (!row) fail(404, 'MEETING_NOT_FOUND', 'Встреча не найдена.');
        const outgoing = row.requester_id === id;
        const target = { accept: 'confirmed', decline: 'declined', cancel: 'cancelled' }[action];
        if ((action !== 'cancel' && outgoing) || (action === 'cancel' && !outgoing && row.status === 'pending')) {
          fail(403, 'MEETING_ACTION_FORBIDDEN', 'Это действие недоступно для вашей роли.');
        }
        if (row.status === target) return meeting(row, id);
        if (row.starts_at <= new Date().toISOString() ||
            (row.status !== 'pending' && !(action === 'cancel' && row.status === 'confirmed'))) {
          fail(409, 'MEETING_ACTION_UNAVAILABLE', 'Статус встречи изменился или время встречи уже наступило.');
        }
        update.run(target, row.id);
        return meeting({ ...row, status: target }, id);
      });
    },

    cancelUpcomingForUser(id, now) {
      cancelUpcoming.run(id, id, now);
    },
  };
}
