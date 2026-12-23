// Attack-style tests of the public web server: what an outsider can send without signing in, and the limits.
import { after, before, test } from 'node:test';
import assert from 'node:assert/strict';
import net from 'node:net';
import { createServer } from './index.mjs';
import { createLimiter } from './limits.mjs';
import { openSecurityStore } from './security-store.mjs';

let app;
let port;
const store = openSecurityStore({ file: ':memory:', pepper: 'p'.repeat(40) });
const config = {
  fineractUrl: 'http://127.0.0.1:9/', tenant: 'default', allowSelfSigned: false, secureCookie: true, trustProxy: true, idleMs: 60_000, absoluteMs: 600_000,
  staticDir: new URL('../public', import.meta.url).pathname, publicUrl: 'https://bank.example', oidc: { issuer: 'https://id.example/realms/x', clientId: 'c', clientSecret: 's' }
};
before(async () => {
  app = createServer(config, { store, mailer: null, log: () => {}, limits: { open: 5 } });
  await new Promise((r) => app.listen(0, '127.0.0.1', r));
  port = app.address().port;
});
after(() => (app.close(), store.close()));

/** Sends bytes as they are: fetch() would tidy the path first. */
const raw = (text) =>
  new Promise((resolve, reject) => {
    const socket = net.connect(port, '127.0.0.1', () => socket.write(text));
    let out = '';
    socket.on('data', (d) => (out += d));
    socket.on('close', () => resolve(out));
    socket.on('error', reject);
  });
const get = (path, headers = '') => raw(`GET ${path} HTTP/1.1\r\nHost: bank.example\r\n${headers}Connection: close\r\n\r\n`);
const post = (path, body, headers = {}) => fetch(`http://127.0.0.1:${port}${path}`, { method: 'POST', body, headers: { 'Content-Type': 'application/json', 'X-Requested-With': 'xmylo', ...headers } });

test('files outside the web folder cannot be read', async () => {
  for (const path of ['/../package.json', '/..%2f..%2fpackage.json', '/%2e%2e/%2e%2e/package.json', '/..%5c..%5cpackage.json', '/assets/..%2f..%2fserver/api.mjs', '/manifest.webmanifest%00.js']) {
    const answer = await get(path);
    assert.doesNotMatch(answer, /^HTTP\/1\.1 (200|500)/, path);
    assert.doesNotMatch(answer, /"dependencies"|createApi/, path);
  }
});

test('malformed addresses are refused, not server errors', async () => {
  for (const path of ['/%', '/api/savings/%E0%A4%A', '/api/%ff']) assert.match(await get(path), /^HTTP\/1\.1 40[0-4]/, path);
});

test('every page carries the protective headers', async () => {
  const answer = await get('/manifest.webmanifest');
  for (const h of [/content-security-policy: .*script-src 'self';.*frame-ancestors 'none'/i, /strict-transport-security: max-age=\d{8}/i, /x-content-type-options: nosniff/i, /x-frame-options: DENY/i, /referrer-policy: no-referrer/i]) assert.match(answer, h);
  assert.doesNotMatch(answer, /x-powered-by|^server:/im);
});

test('another website cannot send requests as the customer', async () => {
  assert.equal((await post('/api/transfers', '{}', { 'X-Requested-With': '' })).status, 403);
  assert.equal((await post('/api/transfers', '{}', { Origin: 'https://evil.example' })).status, 403);
  assert.equal((await post('/api/transfers', '{}', { Origin: 'null' })).status, 403);
  assert.equal((await post('/api/transfers', '{}', { 'Sec-Fetch-Site': 'cross-site' })).status, 403);
  assert.equal((await post('/api/transfers', 'a=1', { 'Content-Type': 'text/plain' })).status, 403);
});

test('nothing works without a session, and a guessed session id is refused', async () => {
  for (const path of ['/api/overview', '/api/savings/1', '/api/payments', '/api/profile', '/api/kyc']) {
    assert.match(await get(path), /^HTTP\/1\.1 401/, path);
    assert.match(await get(path, `Cookie: __Host-xmylo_sid=${'A'.repeat(43)}\r\n`), /^HTTP\/1\.1 401/, path);
  }
  assert.equal((await post('/api/transfers', '{"amount":"1"}')).status, 401);
});

test('oversized bodies are cut off', async () => {
  const answer = await post('/api/open/start', JSON.stringify({ bvn: '1'.repeat(200_000) }), { 'X-Forwarded-For': '9.9.9.9' }).catch(() => ({ status: 413 }));
  assert.equal(answer.status, 413);
});

test('account opening is limited per address, and a forged X-Forwarded-For does not get round it', async () => {
  let last;
  for (let i = 0; i < 7; i++) last = await post('/api/open/start', '{}', { 'X-Forwarded-For': `1.2.3.${i}, 7.7.7.7` });
  assert.equal(last.status, 429);
  assert.notEqual((await post('/api/open/start', '{}', { 'X-Forwarded-For': '8.8.4.4' })).status, 429);
});

test('one session cannot walk account numbers or fire off payments', () => {
  let t = 0;
  const limiter = createLimiter({ now: () => t });
  const tries = (path, n) => { for (let i = 0; i < n; i++) limiter.session('s1', 'POST', path); };
  tries('/api/name-enquiry', 20);
  assert.throws(() => tries('/api/payments', 1), (e) => e.status === 429);
  limiter.session('s2', 'POST', '/api/payments'); // someone else is not affected
  t = 61_000;
  tries('/api/name-enquiry', 1);
});
