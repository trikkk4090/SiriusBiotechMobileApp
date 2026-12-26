import { createHash } from 'node:crypto';
import { localInbox, testAddress } from './policy.mjs';
import { VenueRouteError } from '../venue-routing.mjs';
export { fail, send, sendError, readBody, readJson, normalizeEmail, validateEmail, digest, readProfile, nowIso as iso };
export const check = (ok,message) => { if(!ok) fail(400,'INVALID',message); };
const nowIso = () => new Date().toISOString();
const digest = value => createHash('sha256').update(value).digest('hex');
const categories = new Set([
  'Сотрудник научно-образовательной организации', 'Студент',
  'Сотрудник коммерческой организации или НКО', 'Спикер', 'Партнёр', 'Организатор'
]);
function normalizePhone(value) {
  let digits = String(value || '').replace(/\D/g, '');
  if (digits.length === 11 && digits.startsWith('8')) digits = `7${digits.slice(1)}`;
  else if (digits.length === 10) digits = `7${digits}`;
  return digits;
}
class HttpError extends Error { constructor(status, code, message) { super(message); this.status = status; this.code = code; } }
const fail = (status, code, message) => { throw new HttpError(status, code, message); };
function send(res, status, payload) {
  res.writeHead(status, { 'Content-Type': 'application/json; charset=utf-8', 'Cache-Control': 'no-store' });
  res.end(JSON.stringify(payload));
}
function sendError(res, error) {
  const expected = error instanceof HttpError || error instanceof VenueRouteError;
  const status = expected ? error.status : 500;
  const code = expected ? error.code : 'INTERNAL_ERROR';
  const message = expected ? error.message : 'Внутренняя ошибка сервера.';
  if (status === 500) console.error('Internal request error',error.code);
  return send(res, status, { error: { code, message } });
}
async function readBody(req, maxBytes) {
  if (Number(req.headers['content-length']) > maxBytes) {
    req.resume();
    fail(413, 'BODY_TOO_LARGE', 'Запрос слишком большой.');
  }
  const chunks = [];
  let size = 0;
  for await (const chunk of req.iterator({ destroyOnReturn: false })) {
    size += chunk.length;
    if (size > maxBytes) {
      req.resume();
      fail(413, 'BODY_TOO_LARGE', 'Запрос слишком большой.');
    }
    chunks.push(chunk);
  }
  return Buffer.concat(chunks, size);
}
async function readJson(req, maxBytes = 64 * 1024) {
  const raw = (await readBody(req, maxBytes)).toString('utf8');
  try { const data=raw ? JSON.parse(raw) : {}; if(!data || Array.isArray(data) || typeof data!=='object') throw Error(); return data; }
  catch { fail(400, 'INVALID_JSON', 'Не удалось прочитать данные запроса.'); }
}
function normalizeEmail(value) { return String(value || '').trim().toLowerCase(); }
function validateEmail(email) {
  if (localInbox && !testAddress(email)) fail(400, 'TEST_EMAIL_ONLY', 'Для локального ящика нужен адрес @example.test.');
  if (email.length > 254 || /[,;<>":()\\\x00-\x1f]/.test(email) || !/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email)) fail(400, 'INVALID_EMAIL', 'Введите корректный адрес электронной почты.');
}
function readProfile(body) {
  const fullName = String(body.fullName || '').trim();
  const organization = String(body.organization || '').trim();
  const positionStatus = String(body.positionStatus || '').trim();
  const category = String(body.category || '').trim();
  const interests = Array.isArray(body.interests) ? [...new Set(body.interests.map(x => String(x).trim()).filter(Boolean))].slice(0, 30) : [];
  const about = String(body.about || '').trim().slice(0, 2000);
  const phone = String(body.phone || '').trim().slice(0, 40);
  const phoneNormalized = normalizePhone(phone);
  const avatarSpecified = Object.hasOwn(body, 'avatarBase64');
  let avatarData = null;
  let avatarMimeType = null;
  if (avatarSpecified && body.avatarBase64 != null && body.avatarBase64 !== '') {
    if (typeof body.avatarBase64 !== 'string' || body.avatarBase64.length > 700_000) fail(413, 'AVATAR_TOO_LARGE', 'Фото должно быть не больше 512 КБ.');
    if (body.avatarMimeType !== 'image/jpeg') fail(400, 'INVALID_AVATAR_TYPE', 'Фото профиля должно быть в формате JPEG.');
    avatarData = Buffer.from(body.avatarBase64, 'base64');
    if (avatarData.length < 4 || avatarData.length > 512 * 1024 || avatarData[0] !== 0xff || avatarData[1] !== 0xd8 || avatarData[avatarData.length - 2] !== 0xff || avatarData[avatarData.length - 1] !== 0xd9 || avatarData.toString('base64') !== body.avatarBase64) fail(400, 'INVALID_AVATAR', 'Не удалось прочитать фото профиля.');
    avatarMimeType = 'image/jpeg';
  }
  if (fullName.length < 2 || fullName.length > 120) fail(400, 'INVALID_PROFILE', 'Укажите имя и фамилию (2–120 символов).');
  if (!organization || organization.length > 180) fail(400, 'INVALID_PROFILE', 'Укажите организацию (до 180 символов).');
  if (!positionStatus || positionStatus.length > 120) fail(400, 'INVALID_PROFILE', 'Укажите должность или статус.');
  if (!categories.has(category)) fail(400, 'INVALID_CATEGORY', 'Выберите категорию участника из списка.');
  if (phone && (phoneNormalized.length < 7 || phoneNormalized.length > 15 || !/^[+0-9().\s-]+$/.test(phone))) fail(400, 'INVALID_PHONE', 'Проверьте формат номера телефона.');
  return { fullName, organization, positionStatus, category, interests, about, phone, phoneNormalized, avatarSpecified, avatarData, avatarMimeType };
}
