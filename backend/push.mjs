// A waiting HTTP connection holds no database client. Subscribe before reading
// the inbox so a commit racing the SELECT never leaves the device asleep.
const listeners = new Map();
export function wakePush(id) {
  for (const resolve of listeners.get(id) || []) resolve();
}

export async function deliverPush(res, url, id, { read, authorize, send, fail }) {
  const value = url.searchParams.get('after');
  if (value !== null && (!/^\d+$/.test(value) || !Number.isSafeInteger(Number(value))))
    fail(400, 'INVALID_CURSOR', 'Неверная позиция уведомлений.');
  const after = value === null ? null : Number(value);
  const wait = after !== null && url.searchParams.get('wait') !== '0';
  const group = listeners.get(id) || new Set();
  if (wait && group.size >= 12) fail(429, 'PUSH_BUSY', 'Слишком много подключений.');
  let wake, timer;
  const signal = new Promise(resolve => { wake = resolve; });
  if (wait) {
    listeners.set(id, group);
    group.add(wake);
    res.once('close', wake);
  }
  try {
    let batch = await read(id, after);
    if (wait && batch.next === after && !res.destroyed) {
      timer = setTimeout(() => wake('timeout'), 45000);
      const reason = await signal;
      if (res.destroyed) return;
      // A logout, block or policy change during the wait must take effect.
      await authorize();
      if (reason !== 'timeout') batch = await read(id, after);
    }
    if (!res.destroyed) send(res, 200, batch);
  } finally {
    clearTimeout(timer);
    res.off('close', wake);
    group.delete(wake);
    if (!group.size && listeners.get(id) === group) listeners.delete(id);
  }
}

export function pushPage(rows, after) {
  // Advance past retracted messages even when nothing may be displayed.
  const events = rows.filter(row => row.action).map(({id, action, programTitle}) => {
    // Only the published program title belongs in a reminder. Keep private chats
    // and meeting topics out of the device notification payload.
    if ((action === 'program15' || action === 'program5') && programTitle?.trim()) {
      const title = programTitle.trim().replace(/\s+/gu, ' ');
      return {id, action, programTitle: Array.from(title).slice(0, 512).join('')};
    }
    return {id, action};
  });
  return {next: rows.at(-1)?.id ?? after, events};
}
