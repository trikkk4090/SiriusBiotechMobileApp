import {fail} from './http.mjs';

// Closing the forum only affects access. Keep scheduled closing compatible
// with existing installations, independently of the meeting schedule.
export function accessOpen(settings, now = Date.now()) {
  return !settings.purgedAt && settings.draft === false &&
    (!settings.closeAt || Date.parse(settings.closeAt) > now);
}

export function requireOpen(settings) {
  if (settings.purgedAt) fail(410,'PURGED','Данные форума ранее удалены.');
  if (!accessOpen(settings)) fail(403,'CLOSED','Доступ к форуму закрыт организатором. '+settings.contact);
}
