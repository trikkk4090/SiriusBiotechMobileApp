// Desktop OAuth flow. Never copy a code, client secret or refresh token into the terminal.
import { randomBytes, createHash } from 'node:crypto';
import { once } from 'node:events';
import { readFileSync, writeFileSync, existsSync, mkdirSync } from 'node:fs';
import { createServer } from 'node:http';
import { googleToken, sendScope, gmailAccount } from '../backend/gmail.mjs';

async function authorize(clientId, verifier) {
  const state = randomBytes(32).toString('base64url');
  const server = createServer();
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  const redirect_uri = 'http://127.0.0.1:' + server.address().port + '/';
  const params = new URLSearchParams({
    client_id: clientId, scope: sendScope, redirect_uri, response_type: 'code',
    access_type: 'offline', prompt: 'consent', state, code_challenge_method: 'S256',
    code_challenge: createHash('sha256').update(verifier).digest('base64url'),
  });
  let timer;
  try {
    const code = await new Promise((resolve, reject) => {
      timer = setTimeout(() => reject(Error('Gmail authorization timed out')), 300000);
      server.on('request', (req, res) => {
        const url = URL.parse(req.url, redirect_uri);
        res.setHeader('Cache-Control', 'no-store');
        res.setHeader('Referrer-Policy', 'no-referrer');
        if (!url || req.method !== 'GET' || url.href.split('?')[0] !== redirect_uri ||
            req.headers.host !== new URL(redirect_uri).host || url.searchParams.get('state') !== state) {
          res.writeHead(400).end();
          return;
        }
        const value = url.searchParams.get('code');
        res.end('Return to your terminal and close this tab.');
        if (value) resolve(value);
        else reject(Error('Gmail authorization declined'));
      });
      console.log('Откройте в браузере на этом компьютере и выберите ящик отправителя\nhttps://accounts.google.com/o/oauth2/v2/auth?' + params);
    });
    return { redirect_uri, code };
  } finally {
    clearTimeout(timer);
    server.close();
  }
}

async function main() {
  const directory = new URL('../server-config/vps/', import.meta.url);
  const file = new URL('gmail.json', directory);
  if (existsSync(file)) throw Error('Move the previous server-config/vps/gmail.json to a safe location before rotating.');
  if (!process.argv[2]) throw Error('Usage: node tools/authorize-gmail.mjs <desktop-client.json> <sender>');
  let installed;
  try { installed = JSON.parse(readFileSync(process.argv[2], 'utf8')).installed; }
  catch { throw Error('Cannot read desktop client file'); }
  if (!installed?.client_id || !installed.client_secret) throw Error('Expected OAuth Desktop app credentials');
  const sender = process.argv[3];
  if (!sender || !/^[^@<>",;\s]+@[^@<>",;\s]+\.[^@<>",;\s]+$/.test(sender)) throw Error('Specify the sender mailbox');
  const { client_id, client_secret } = installed;
  const code_verifier = randomBytes(48).toString('base64url');
  const grant = await authorize(client_id, code_verifier);
  const { refresh_token, scope } = await googleToken({
    client_id, client_secret, code_verifier, ...grant, grant_type: 'authorization_code',
  });
  if (!refresh_token || scope !== sendScope) throw Error('Expected offline access with gmail.send only');
  mkdirSync(directory, { recursive: true, mode: 0o700 });
  writeFileSync(file, JSON.stringify({ client_id, client_secret, refresh_token, sender }), { flag: 'wx', mode: 0o600 });
  await gmailAccount(file).token();
  console.log('Gmail OAuth проверен. Файл server-config/vps/gmail.json создан. Писем не отправлено.');
}

main().catch(error => { console.error(error.message); process.exitCode = 1; });
