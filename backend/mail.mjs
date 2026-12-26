import { runPython } from './python.mjs';
import { gmailAccount } from './gmail.mjs';

const smtp = Object.fromEntries(Object.entries(process.env).filter(([key]) => key.startsWith('SMTP_')));
const disabled = process.env.SIRIUS_MAIL_DISABLED === 'true';
if (disabled && (smtp.SMTP_HOST || process.env.SIRIUS_GMAIL_FILE || process.env.SIRIUS_LOCAL_INBOX === 'true')) {
  throw Error('Remove mail credentials before disabling email');
}
const gmail = process.env.SIRIUS_GMAIL_FILE && gmailAccount(process.env.SIRIUS_GMAIL_FILE);
if (gmail && (smtp.SMTP_HOST || process.env.SIRIUS_LOCAL_INBOX === 'true')) throw Error('Choose one mail provider');
export const mailer = {
  provider: disabled ? 'disabled' : gmail ? 'gmail' : 'smtp',
  configured: Boolean(gmail || (smtp.SMTP_HOST && smtp.SMTP_FROM)),
  send: sendMail,
};

async function sendMail(recipient, purpose, code) {
  if (disabled) throw Error('Mail disabled');
  // Keep the refresh token in Node. Only the short-lived bearer goes through the pipe.
  let bearer;
  if (gmail) {
    try { bearer = await gmail.token(); }
    catch (err) { console.warn('Gmail authorization failed'); throw err; }
  }
  return new Promise((resolve, reject) => {
    const child = runPython('mail.py', gmail ? { SMTP_FROM: gmail.sender } : smtp);
    const timer = setTimeout(() => child.kill(), 25000);
    let diagnostic = '';
    child.stderr.on('data', chunk => { diagnostic += chunk.toString().slice(0, 100); });
    child.stdin.on('error', reject);
    child.once('error', reject);
    child.once('close', status => {
      clearTimeout(timer);
      if (status === 0) return resolve();
      const safe = diagnostic.trim();
      const reason = /^[A-Za-z]+(?: [45]\d{2}(?: [45]\.\d{1,3}\.\d{1,3})?)?$/.test(safe)
        ? safe : child.killed ? 'WorkerTimeout' : 'WorkerFailed';
      if (gmail && reason === 'GmailUnauthorized') gmail.invalidate();
      console.warn(gmail ? 'Gmail delivery failed:' : 'SMTP delivery failed:', reason);
      reject(new Error(reason));
    });
    child.stdin.end(JSON.stringify({ recipient, purpose, code, bearer }));
  });
}
