import { fail, iso as nowIso } from './http.mjs';
import { rows } from './database.mjs';
export { remoteContentAdminCode, publishedContent, listLocalContent };
async function listLocalContent(kind) {
  return (await rows('SELECT payload_json FROM local_content WHERE kind=$1 ORDER BY updated_at DESC',kind)).map(x=>JSON.parse(x.payload_json));
}
const remoteContentAdminCode = process.env.SIRIUS_CONTENT_ADMIN_CODE || '';
const remoteContentBaseUrl = remoteContentAdminCode ? contentPanelBaseUrl() : null;
const remoteContentCacheTtlMs = Math.max(5_000, Number(process.env.SIRIUS_CONTENT_CACHE_TTL_MS) || 30_000);
let remoteContentCookie = '';
let remoteContentLogin;
let panelLoginPause;
const manualRefreshInterval = 5_000;
const remoteContentCache = new Map();
const remoteContentRequests = new Map();
function contentPanelBaseUrl() {
  const configError = 'SIRIUS_CONTENT_BASE_URL must use HTTPS without credentials, a query, or a fragment (HTTP loopback is allowed in development).';
  const url = URL.parse(process.env.SIRIUS_CONTENT_BASE_URL || '');
  if (!url) throw new Error(configError);
  const localHttp = process.env.NODE_ENV === 'development' && url.protocol === 'http:' &&
    ['127.0.0.1', '[::1]'].includes(url.hostname);
  if ((!localHttp && url.protocol !== 'https:') || url.username || url.password || url.search || url.hash) {
    throw new Error(configError);
  }
  // Accept either the base URL or the address shown on the organizer login page.
  const basePath = url.pathname.replace(/\/+$/, '').replace(/\/admin(?:\/login)?$/, '');
  return `${url.origin}${basePath}`;
}

function panelConnectionFailed(error) {
  const code = error.cause?.code;
  if (typeof code === 'string' && /^[A-Z0-9_]+$/.test(code) && /CERT|TLS|SSL|ISSUER|SELF_SIGNED/.test(code)) {
    console.error(`Content panel TLS certificate verification failed: ${code}`);
  }
  fail(502, 'CONTENT_SOURCE_UNAVAILABLE', 'Панель организатора временно недоступна.');
}

function panelAuthFailed(reason, message) {
  remoteContentCookie = '';
  if (!panelLoginPause || Date.now() >= panelLoginPause.until) {
    console.error(`Content panel authentication failed: ${reason}. Login paused for 30 seconds.`);
  }
  panelLoginPause = { until: Date.now() + 30_000, message };
  fail(502, 'CONTENT_SOURCE_AUTH_FAILED', message);
}

async function loginToContentPanel() {
  if (!remoteContentAdminCode) {
    fail(503, 'CONTENT_SYNC_NOT_CONFIGURED', 'На сервере не настроен доступ к панели организатора.');
  }
  let response;
  try {
    response = await fetch(`${remoteContentBaseUrl}/admin/login`, {
      method: 'POST',
      redirect: 'error',
      signal: AbortSignal.timeout(5_000),
      headers: { 'Accept': 'application/json', 'Content-Type': 'application/json' },
      body: JSON.stringify({ code: remoteContentAdminCode })
    });
  } catch (error) {
    panelConnectionFailed(error);
  }
  await response.body?.cancel();
  if (!response.ok) {
    let message = 'Не удалось войти в панель организатора. Проверьте журнал сервера.';
    if (response.status === 401 || response.status === 403) {
      message = 'Панель отклонила вход. Проверьте код организатора и его доступ.';
    } else if (response.status === 404 || response.status === 405) {
      message = 'По настроенному адресу не найден вход в панель. Проверьте адрес в настройках сервера.';
    }
    panelAuthFailed(`login returned HTTP ${response.status}`, message);
  }
  const cookie = response.headers.getSetCookie().map(value => value.split(';', 1)[0]).filter(Boolean).join('; ');
  if (!cookie) panelAuthFailed('login returned no session cookie', 'Панель не выдала сеанс. Проверьте адрес панели и код организатора.');
  return cookie;
}

async function getContentCookie(rejectedCookie) {
  if (panelLoginPause && Date.now() < panelLoginPause.until) {
    fail(502, 'CONTENT_SOURCE_AUTH_FAILED', panelLoginPause.message);
  }
  if (remoteContentCookie && remoteContentCookie !== rejectedCookie) return remoteContentCookie;
  remoteContentLogin ??= loginToContentPanel().finally(() => { remoteContentLogin = undefined; });
  remoteContentCookie = await remoteContentLogin;
  return remoteContentCookie;
}

function publishedPosts(payload) {
  if (!Array.isArray(payload)) fail(502, 'NEWS_SOURCE_INVALID', 'Панель организатора вернула новости в неизвестном формате.');
  return payload.filter(row => row?.label === 'PUBLISHED')
    .map((row, index) => ({
      id: String(row.id || `post-${index}`),
      title: String(row.title || '').trim(),
      description: String(row.description || '').trim(),
      date: String(row.date || '').trim(),
      startTime: String(row.start_time || row.startTime || '').trim(),
      endTime: String(row.end_time || row.endTime || '').trim(),
      room: String(row.room ?? '').trim(),
      label: String(row.label || '').trim()
    }))
    .filter(row => row.title);
}

function publishedSessions(payload, allowUnlabelled = false) {
  return payload.filter(row => {
    if (!row) return false;
    const status = row.label || row.status;
    return status === 'PUBLISHED' || /^ADAPTED\d{4}$/.test(status) || (allowUnlabelled && !status);
  }).map(row => {
    const speakers = Array.isArray(row.speakers) ? row.speakers : [];
    return {
      id: String(row.id ?? '').trim(),
      title: String(row.title ?? '').trim(),
      date: String(row.date ?? '').trim(),
      startTime: String(row.startTime ?? row.start_time ?? '').trim(),
      endTime: String(row.endTime ?? row.end_time ?? '').trim(),
      room: String(row.room ?? '').trim(),
      description: String(row.description ?? '').trim(),
      speakers: [...new Set(speakers.map(speaker =>
        String((typeof speaker === 'string' ? speaker : speaker?.name) ?? '').trim()).filter(Boolean))],
      speaker: String(row.speaker ?? '').trim(),
    };
  }).filter(row => row.id && row.title && /^\d{4}-\d{2}-\d{2}$/.test(row.date));
}

async function readRemoteContent(kind, cookie) {
  let response;
  try {
    response = await fetch(`${remoteContentBaseUrl}/admin/api/${kind}`, {
      redirect: 'error',
      signal: AbortSignal.timeout(5_000),
      headers: { 'Accept': 'application/json', 'Cookie': cookie }
    });
  } catch (error) {
    panelConnectionFailed(error);
  }
  return response;
}

async function loadRemoteContent(kind) {
  const cookie = await getContentCookie();
  let response = await readRemoteContent(kind, cookie);
  if (response.status === 401 || response.status === 403) {
    await response.body?.cancel();
    response = await readRemoteContent(kind, await getContentCookie(cookie));
  }
  if (!response.ok) {
    await response.body?.cancel();
    if (response.status === 401 || response.status === 403) {
      panelAuthFailed(`reading content returned HTTP ${response.status}`, 'Сеанс панели не даёт доступа к контенту. Проверьте права кода организатора.');
    }
    fail(502, 'CONTENT_SOURCE_UNAVAILABLE', 'Не удалось загрузить данные из панели организатора.');
  }
  let payload;
  try { payload = await response.json(); }
  catch { fail(502, 'CONTENT_SOURCE_INVALID', 'Панель организатора вернула некорректный ответ.'); }
  if (!Array.isArray(payload)) fail(502, 'CONTENT_SOURCE_INVALID', 'Панель организатора вернула данные в неизвестном формате.');
  const records = kind === 'posts' ? publishedPosts(payload) : publishedSessions(payload);
  const result = { [kind]: records, fetchedAt: Date.now(), syncedAt: nowIso() };
  remoteContentCache.set(kind, result);
  return result;
}

function fetchRemoteContent(kind, force) {
  const cached = remoteContentCache.get(kind);
  const maxAge = force ? manualRefreshInterval : remoteContentCacheTtlMs;
  if (cached && Date.now() - cached.fetchedAt < maxAge) return cached;
  if (!remoteContentRequests.has(kind)) {
    remoteContentRequests.set(kind, loadRemoteContent(kind).finally(() => remoteContentRequests.delete(kind)));
  }
  return remoteContentRequests.get(kind);
}
async function publishedContent(kind, force = false) {
  if (!remoteContentAdminCode) {
    const local = await listLocalContent(kind);
    return kind === 'posts'
      ? { posts: publishedPosts(local), syncedAt: nowIso() }
      : { sessions: publishedSessions(local, true) };
  }
  const result = await fetchRemoteContent(kind, force);
  return { [kind]: result[kind], syncedAt: result.syncedAt };
}
