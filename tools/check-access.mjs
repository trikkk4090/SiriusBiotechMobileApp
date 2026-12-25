// Read-only probe from the machine that runs it. No accounts or tokens needed.
import http from 'node:http';
import https from 'node:https';
import { parseArgs } from 'node:util';

function address(value, panel = false) {
  const url = URL.parse(value);
  const loopback = url && ['localhost', '127.0.0.1', '[::1]'].includes(url.hostname);
  if (!url || url.username || url.password || url.search || url.hash ||
      !(url.protocol === 'https:' || (!panel && loopback && url.protocol === 'http:'))) {
    throw new Error('Use an HTTPS URL without credentials, query or fragment. HTTP is only allowed for the local API.');
  }
  return url;
}

async function probe(url, expected, html = false) {
  const client = url.protocol === 'https:' ? https : http;
  const response = await new Promise((resolve, reject) => {
    client.get(url, {
      signal: AbortSignal.timeout(10000),
      headers: { Accept: html ? 'text/html' : 'application/json' },
    }, resolve).on('error', reject);
  });
  // http.get does not follow redirects. A web login or a proxy error is not an API response.
  const expiry = response.socket.getPeerCertificate?.().valid_to;
  const type = response.headers['content-type']?.split(';')[0].trim().toLowerCase();
  if (response.statusCode !== expected || type !== (html ? 'text/html' : 'application/json')) {
    response.destroy();
    throw new Error(`${url.pathname} returned HTTP ${response.statusCode} (${type || 'unknown content type'})`);
  }
  if (html) {
    response.destroy();
    return expiry;
  }
  let body = '';
  response.setEncoding('utf8');
  for await (const chunk of response) {
    body += chunk;
    if (body.length > 65536) throw new Error('Unexpected response size');
  }
  try { return JSON.parse(body); }
  catch { throw new Error(`Invalid JSON at ${url.pathname}`); }
}

async function main() {
  const { values, positionals } = parseArgs({
    allowPositionals: true, options: { panel: { type: 'string' } },
  });
  if (positionals.length > 1) throw new Error('Usage: node tools/check-access.mjs [API_URL] [--panel PANEL_URL]');
  const base = address(positionals[0] ?? `http://127.0.0.1:${process.env.SIRIUS_MAIN_PORT || 8080}`);
  if (!base.pathname.endsWith('/')) base.pathname += '/';
  const health = await probe(new URL('health', base), 200);
  if (health?.service !== 'sirius-api' || health.ok !== true || health.demo || health.database !== 'postgresql') {
    throw new Error('This is not the main Sirius PostgreSQL API. Check the API address, not the admin page.');
  }
  if (health.model !== 'ready') throw new Error('SiriusAI is not ready');
  const account = await probe(new URL('api/v1/users/me', base), 401);
  if (account?.error?.code !== 'SESSION_EXPIRED') throw new Error('Unexpected response from the account API');
  console.log('OK: main API, PostgreSQL, SiriusAI and protected account route');
  if (health.mail === 'mailpit') {
    if (base.protocol === 'https:') throw new Error('Test inbox Mailpit configured on HTTPS endpoint');
    console.log('Local test inbox only (Mailpit)');
  } else if (health.mail !== 'smtp' || !health.smtpConfigured) {
    throw new Error('Missing SMTP configuration');
  } else {
    console.log('SMTP configured. Delivery has not been tested.');
  }
  if (values.panel !== undefined) {
    if (health.content !== 'panel') throw new Error('API uses local content. Check the external panel settings.');
    const expires = await probe(address(values.panel, true), 200, true);
    console.log(`OK: panel page accessible, TLS certificate expires ${expires}. Panel login has not been tested.`);
  }
}

main().catch(error => {
  console.error('Access check failed:', error.code || error.message);
  process.exitCode = 1;
});
