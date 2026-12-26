import { readFileSync } from 'node:fs';

export const sendScope = 'https://www.googleapis.com/auth/gmail.send';

export async function googleToken(fields) {
  try {
    const response = await fetch('https://oauth2.googleapis.com/token', {
      method: 'POST', body: new URLSearchParams(fields),
      redirect: 'error', signal: AbortSignal.timeout(10000),
    });
    if (response.ok) {
      const result = await response.json();
      if (result.access_token && result.expires_in > 60 &&
          (!result.scope || result.scope.split(' ').includes(sendScope))) return result;
    }
  } catch { /* Do not expose response bodies, credentials or authorization codes. */ }
  throw Error('Gmail OAuth failed. Check connectivity and gmail.send authorization.');
}

export function gmailAccount(file) {
  let config;
  try { config = JSON.parse(readFileSync(file, 'utf8')); }
  catch { throw Error('Cannot read Gmail OAuth configuration'); }
  const { client_id, client_secret, refresh_token, sender } = config ?? {};
  if (![client_id, client_secret, refresh_token, sender].every(v => typeof v === 'string' && /^\S+$/.test(v)) ||
      !/^[^@<>",;]+@[^@<>",;]+\.[^@<>",;]+$/.test(sender)) throw Error('Incomplete Gmail OAuth configuration');
  let access, pending, expires = 0;
  async function refresh() {
    const result = await googleToken({ client_id, client_secret, refresh_token, grant_type: 'refresh_token' });
    expires = Date.now() + (result.expires_in - 60) * 1000;
    access = result.access_token;
    return access;
  }
  return {
    sender,
    token() {
      if (Date.now() < expires) return Promise.resolve(access);
      return pending ??= refresh().finally(() => { pending = undefined; });
    },
    invalidate() { expires = 0; },
  };
}
