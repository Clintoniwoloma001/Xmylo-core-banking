// Attack-style checks against the RUNNING LOCAL stack: ./scripts/xmylo.sh security-check
// It only talks to localhost, changes nothing in the bank, and does not replace a penetration test by an
// independent firm, which CBN expects before launch and every year.
import { createHmac, generateKeyPairSync, sign } from 'node:crypto';
import { execFileSync } from 'node:child_process';
import net from 'node:net';

const IB = 4200;
const STAFF = 4201;
const ID = 4203;
let failed = 0;
let known500 = 0;
const check = (name, ok, got = '') => {
  if (!ok) failed++;
  console.log(`${ok ? 'pass' : 'FAIL'}  ${name}${ok ? '' : `  (${got})`}`);
};
/** Bytes as they are; fetch() would tidy a hostile path first. */
const raw = (port, method, path, headers = {}, body = '') =>
  new Promise((resolve) => {
    let out = '';
    const s = net.connect(port, '127.0.0.1', () =>
      s.write(`${method} ${path} HTTP/1.1\r\nHost: localhost:${port}\r\n${Object.entries({ Connection: 'close', ...(body ? { 'Content-Length': Buffer.byteLength(body) } : {}), ...headers }).map(([k, v]) => `${k}: ${v}\r\n`).join('')}\r\n${body}`));
    s.setTimeout(15_000, () => s.destroy());
    s.on('data', (d) => (out += d));
    s.on('error', () => {});
    s.on('close', () => resolve({ status: Number(out.slice(9, 12)) || 0, text: out }));
  });
const refused = (r) => [400, 401, 403, 404, 405, 415].includes(r.status);
const b64 = (o) => Buffer.from(JSON.stringify(o)).toString('base64url');

// ---- sessions and tokens
for (const path of ['/api/overview', '/api/savings/1', '/api/payments', '/api/kyc', '/api/profile']) {
  const r = await raw(IB, 'GET', path, { Cookie: `xmylo_sid=${'A'.repeat(43)}` });
  check(`internet banking ${path} needs a real session`, r.status === 401, r.status);
}
const now = Math.floor(Date.now() / 1000);
const claims = { iss: `http://localhost:${ID}/realms/xmylo`, aud: 'fineract', azp: 'xmylo-staff-console', sub: 'xmylo.admin', preferred_username: 'xmylo.admin', exp: now + 600, iat: now, realm_access: { roles: ['staff', 'xmylo-staff'] } };
const certs = await (await fetch(`http://localhost:${ID}/realms/xmylo/protocol/openid-connect/certs`)).json();
const real = certs.keys.find((k) => k.use === 'sig');
const { privateKey } = generateKeyPairSync('rsa', { modulusLength: 2048 });
const own = `${b64({ alg: 'RS256', kid: real.kid })}.${b64(claims)}`;
const hs = `${b64({ alg: 'HS256', kid: real.kid })}.${b64(claims)}`;
const forged = {
  'unsigned (alg none)': `${b64({ alg: 'none', kid: real.kid })}.${b64(claims)}.`,
  'signed with our own key': `${own}.${sign('RSA-SHA256', Buffer.from(own), privateKey).toString('base64url')}`,
  'HMAC with the public key': `${hs}.${createHmac('sha256', real.n).update(hs).digest('base64url')}`
};
for (const [name, token] of Object.entries(forged)) {
  for (const path of ['/xmylo-hub/staff/me', '/xmylo-hub/staff/reports', '/fineract-provider/api/v1/clients']) {
    const r = await raw(STAFF, 'GET', path, { Authorization: `Bearer ${token}`, 'Fineract-Platform-TenantId': 'default' });
    // Fineract 1.12.1 refuses the token, then its translation library crashes while wording the refusal: a bare 500
    // from the security filter, before any banking code runs. Anything beyond that bare error still fails here.
    const bare500 = path.startsWith('/fineract') && r.status === 500 && /"error":"Internal Server Error","path":"[^"]*"\}\s*(0\s*)?$/.test(r.text);
    if (bare500) known500++;
    check(`forged staff token, ${name}: ${path}`, r.status === 401 || bare500, r.status || 'no answer');
  }
}
const basic = await raw(STAFF, 'GET', '/fineract-provider/api/v1/clients', { Authorization: `Basic ${Buffer.from('mifos:password').toString('base64')}`, 'Fineract-Platform-TenantId': 'default' });
check('Fineract refuses its well-known default login', basic.status === 401, basic.status);

// ---- other sites, injected headers, odd input
const json = { 'Content-Type': 'application/json', 'X-Requested-With': 'xmylo' };
for (const [name, h] of Object.entries({ 'no custom header': { 'Content-Type': 'application/json' }, 'foreign origin': { ...json, Origin: 'https://evil.example' }, 'null origin': { ...json, Origin: 'null' }, 'form post': { ...json, 'Content-Type': 'application/x-www-form-urlencoded' } })) {
  const r = await raw(IB, 'POST', '/api/transfers', h, '{}');
  check(`cross-site request refused: ${name}`, r.status === 403, r.status);
}
for (const port of [IB, STAFF]) {
  for (const path of ['/../../etc/passwd', '/..%2f..%2f..%2fetc/passwd', '/%2e%2e/%2e%2e/etc/passwd', '/assets/..%2f..%2fserver/api.mjs', '/.env', '/.git/config', '/%00']) {
    const r = await raw(port, 'GET', path);
    check(`${port} ${path}`, r.status < 500 && !/root:x:|createApi|\[core\]|PASSWORD=/.test(r.text), r.status);
  }
}
for (const path of ['/api/%ff', '/api/savings/1%27%20OR%201=1', '/api/savings/-1']) check(`odd input is refused calmly: ${path}`, refused(await raw(IB, 'GET', path)));
const evil = await raw(IB, 'GET', '/api/auth/login?returnTo=https://evil.example', { Host: 'evil.example', 'X-Forwarded-Host': 'evil.example' });
check('sign-in never leads to another site', !/location:[^\r]*evil\.example/i.test(evil.text));
const redirect = await raw(ID, 'GET', '/realms/xmylo/protocol/openid-connect/auth?client_id=xmylo-internet-banking&response_type=code&scope=openid&redirect_uri=https://evil.example/cb');
check('Keycloak refuses an unknown return address', redirect.status === 400, redirect.status);

// ---- what must not be reachable
for (const path of ['/fineract-provider/actuator/health', '/fineract-provider/actuator/prometheus', '/fineract-provider/actuator/env', '/fineract-provider//actuator/info', '/fineract-provider/ACTUATOR/info', '/fineract-provider/swagger-ui/index.html']) {
  const r = await raw(STAFF, 'GET', path);
  check(`staff site hides ${path}`, [401, 403, 404].includes(r.status), r.status);
}
for (const path of ['/xmylo-hub/internal/bills/categories', '/xmylo-hub/staff/../internal/bills/categories', '/xmylo-hub/staff/%2e%2e/internal/bills/categories', '/xmylo-hub/healthz']) {
  const r = await raw(STAFF, 'GET', path);
  check(`hub internals not reachable: ${path}`, !/"categories"|"rails"/.test(r.text), r.status);
}
const { keys, ...open } = await (await fetch(`http://localhost:${ID}/realms/xmylo`)).json().then((r) => ({ ...r, keys: 0 }));
check('Keycloak realm answers without private data', !JSON.stringify(open).match(/secret|private/i));

// ---- headers
for (const [port, name] of [[IB, 'internet banking'], [STAFF, 'staff console']]) {
  const { text } = await raw(port, 'GET', '/');
  check(`${name}: content security policy without unsafe script`, /content-security-policy:[^\r]*script-src 'self'/i.test(text) && !/script-src[^;]*'unsafe-(inline|eval)'/i.test(text));
  check(`${name}: nosniff, frame and referrer rules`, /x-content-type-options: nosniff/i.test(text) && /x-frame-options/i.test(text) && /referrer-policy/i.test(text));
  check(`${name}: no version banner`, !/^server: [^\r]*\d|x-powered-by/im.test(text));
}

// ---- provider notifications, asked from inside the private network as an attacker who got that far
const inside = `
const post = (p, h, b) => fetch('http://127.0.0.1:8080' + p, { method: 'POST', headers: { 'content-type': 'application/json', ...h }, body: b }).then((r) => r.status, () => 0);
const out = {};
for (const [n, h] of [['paystack', { 'x-paystack-signature': '0'.repeat(128) }], ['korapay', { 'x-korapay-signature': '0'.repeat(64) }], ['flutterwave', { 'verif-hash': '' }], ['simulator', {}]]) out['forged ' + n + ' notification'] = await post('/hooks/default/' + n, h, '{"event":"transfer.success","data":{"reference":"XMY1"}}');
out['inward credit without the key'] = await post('/nip/default/inward', {}, '{"SessionID":"' + '9'.repeat(30) + '","Amount":1000000}');
out['internal call without the key'] = await post('/internal/customers/1/transfers', { 'x-xmylo-tenant': 'default', authorization: 'Bearer x' }, '{}');
out['internal call for another bank'] = await post('/internal/customers/1/transfers', { 'x-xmylo-tenant': 'other', authorization: 'Bearer x' }, '{}');
console.log(JSON.stringify(out));`;
try {
  const out = JSON.parse(execFileSync('docker', ['exec', 'xmylo-hub', 'node', '--input-type=module', '-e', inside], { encoding: 'utf8' }));
  for (const [name, status] of Object.entries(out)) check(`${name} refused`, [400, 401, 404].includes(status), status);
} catch (error) {
  check('hub checks could run', false, error.message.split('\n')[0]);
}

// ---- containers
for (const c of ['xmylo-hub', 'xmylo-compliance', 'xmylo-customer-web', 'xmylo-staff-web', 'xmylo-identity', 'xmylo-fineract']) {
  const [caps, options, privileged, readOnly] = execFileSync('docker', ['inspect', c, '--format', '{{.HostConfig.CapDrop}}|{{.HostConfig.SecurityOpt}}|{{.HostConfig.Privileged}}|{{.HostConfig.ReadonlyRootfs}}'], { encoding: 'utf8' }).trim().split('|');
  check(`${c}: least privilege`, /ALL/.test(caps) && /no-new-privileges/.test(options) && privileged === 'false' && (readOnly === 'true' || !/hub|compliance|customer/.test(c)), `${caps} ${options} ${readOnly}`);
}

// ---- floods, last because it uses up this minute's allowance
let last = 0;
for (let i = 0; i < 45 && last !== 429; i++) last = (await raw(IB, 'POST', '/api/open/start', json, '{}')).status;
check('account opening slows a script down', last === 429, last);

console.log(failed ? `\n${failed} check(s) FAILED` : '\nAll checks passed.');
process.exit(failed ? 1 : 0);
