import { runPython } from './python.mjs';

export const mediaLimit = 10_000_000;
function quota(name, fallback) {
  const bytes = Number(process.env[name] ?? fallback);
  if (!Number.isSafeInteger(bytes) || bytes < 1) throw Error('Invalid quota ' + name);
  return bytes;
}
const perUser = quota('SIRIUS_MEDIA_USER_BYTES', 100_000_000);
const forum = quota('SIRIUS_MEDIA_FORUM_BYTES', 10_000_000_000);

export function checkQuota(db, id, size, fail) {
  // Called only within the same BEGIN IMMEDIATE as the insert.
  const used = db.prepare(`SELECT COALESCE(SUM(length(content)),0) AS total,
    COALESCE(SUM(CASE WHEN sender_id=? THEN length(content) ELSE 0 END),0) AS personal
    FROM chat_media JOIN chat_messages ON message_id=id`).get(id);
  enforceQuota(used, size, fail);
}
export function enforceQuota(used, size, fail) {
  if (Number(used.personal) + size > perUser || Number(used.total) + size > forum)
    fail(413, 'MEDIA_QUOTA', 'Недостаточно места для вложения.');
}

let running = 0;
export function validateAvatar(content, fail) {
  return validateMedia(content, 'image/jpeg', (status, code, message) => {
    if (code === 'INVALID_MEDIA') fail(status, 'INVALID_AVATAR', 'Не удалось прочитать фото профиля. Выберите другое фото или удалите его.');
    else fail(status, code, message);
  });
}

export async function validateMedia(content, mime, fail) {
  if (running >= 4) fail(503, 'MEDIA_BUSY', 'Повторите отправку позже.');
  running++;
  try {
    const status = await new Promise(resolve => {
      const child = runPython('check_media.py', { UPLOAD_TYPE: mime });
      const timer = setTimeout(() => child.kill(), 8000);
      child.stdout.resume();
      child.stderr.resume();
      child.stdin.on('error', () => {});
      child.on('error', () => resolve(-1));
      child.once('close', code => { clearTimeout(timer); resolve(code); });
      child.stdin.end(content);
    });
    if (status === 2) fail(415, 'INVALID_MEDIA', 'Неверный формат или повреждённый файл.');
    if (status !== 0) fail(503, 'MEDIA_UNAVAILABLE', 'Проверка вложений недоступна.');
  } finally {
    running--;
  }
}
