import { isIP, SocketAddress } from 'node:net';

export const synthetic = process.env.SIRIUS_SYNTHETIC === 'true';
export const localInbox = process.env.SIRIUS_LOCAL_INBOX === 'true';
if (localInbox !== synthetic || (synthetic &&
    (process.env.NODE_ENV !== 'development' || process.env.SMTP_HOST || process.env.SIRIUS_GMAIL_FILE || process.env.SIRIUS_PRIVATE === 'true'))) {
  throw Error('Mailpit requires an isolated synthetic development database');
}

export function testAddress(email) {
  return /^[^@\s]+@example\.test$/i.test(email);
}

function canonical(ip) {
  if (!isIP(ip) || ip.includes('%')) return null;
  const address = new SocketAddress({address:ip, family:isIP(ip) === 6 ? 'ipv6' : 'ipv4'}).address;
  return address.replace(/^::ffff:(?=\d+\.)/, '');
}

export function proxyAddresses(value) {
  return new Set(value ? value.split(',').map(item => {
    const ip = canonical(item.trim());
    if (!ip) throw Error('SIRIUS_TRUSTED_PROXIES expects exact IP addresses');
    return ip;
  }) : []);
}

const proxies = proxyAddresses(process.env.SIRIUS_TRUSTED_PROXIES);
export function clientAddress(req, trusted = proxies) {
  const peer = canonical(req.socket.remoteAddress || '') || 'unknown';
  // The last proxy must overwrite X-Real-IP. Never parse a client-provided chain.
  if (!trusted.has(peer)) return peer;
  const header = req.headers['x-real-ip'];
  return (typeof header === 'string' && canonical(header)) || peer;
}
