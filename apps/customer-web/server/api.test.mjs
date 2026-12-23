// Runs the server against a fake Keycloak and a fake Fineract: node --test server/
import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import { createHash, generateKeyPairSync, randomBytes, randomUUID, sign } from 'node:crypto';
import { createServer } from './index.mjs';
import { fineractToday, LIMITS } from './api.mjs';
import { createOidc, pkceChallenge } from './oidc.mjs';
import { openSecurityStore, pinProblem, PIN } from './security-store.mjs';

const REALM = '/realms/xmylo';
const CLIENT = { id: 'xmylo-internet-banking', secret: 'test-secret' };
const PUBLIC_URL = 'http://localhost:4200';
const ORIGIN = PUBLIC_URL;
// Keycloak usernames -> customer record (staff have none).
const PEOPLE = {
  ada: { clientId: 2, name: 'Ada Obi', email: 'ada@xmylo.test' },
  bola: { clientId: 6, name: 'Bola Ade', email: 'bola@xmylo.test' },
  chidi: { clientId: 8, name: 'Chidi Eze', email: 'chidi@xmylo.test' },
  dayo: { clientId: 10, name: 'Dayo Ola', email: 'dayo@xmylo.test' },
  emeka: { clientId: 12, name: 'Emeka Obi', email: 'emeka@xmylo.test' },
  fola: { clientId: 14, name: 'Fola Bello', email: 'fola@xmylo.test' }, // over the KYC-tier limit (compliance holds)
  gbenga: { clientId: 16, name: 'Gbenga Ade', email: 'gbenga@xmylo.test' }, // account 4 is a joint account
  hauwa: { clientId: 18, name: 'Hauwa Musa', email: 'hauwa@xmylo.test' }, // pays other banks and bills
  teller: { clientId: null, name: 'Sade Teller', email: 'teller@xmylo.test' }
};

let clockOffsetMs = 0;
const clock = () => Date.now() + clockOffsetMs;
const outbox = [];
const calls = []; // Fineract calls
const kcCalls = []; // Keycloak back-channel calls

// ---------------------------------------------------------------- fake Keycloak

const signingKey = generateKeyPairSync('rsa', { modulusLength: 2048 });
const jwk = { ...signingKey.publicKey.export({ format: 'jwk' }), kid: 'k1', alg: 'RS256', use: 'sig' };
const codes = new Map(); // code -> { sub, nonce, challenge, redirectUri, authTime }
const refreshTokens = new Map(); // token -> { sub, used, ended, sid }
const accessTokens = new Map(); // token -> { sub, exp }
let kcUrl;

function idToken(claims) {
  const enc = (o) => Buffer.from(JSON.stringify(o)).toString('base64url');
  const input = `${enc({ alg: 'RS256', kid: 'k1', typ: 'JWT' })}.${enc(claims)}`;
  return `${input}.${sign('RSA-SHA256', Buffer.from(input), signingKey.privateKey).toString('base64url')}`;
}

function issue(sub, { nonce, authTime, sid = randomUUID() }) {
  const t = Math.floor(clock() / 1000);
  const access = `at-${randomUUID()}`;
  const refresh = `rt-${randomUUID()}`;
  accessTokens.set(access, { sub, exp: clock() + 300_000 });
  refreshTokens.set(refresh, { sub, used: false, ended: false, sid, authTime });
  return {
    access_token: access,
    expires_in: 300,
    refresh_token: refresh,
    refresh_expires_in: 900,
    token_type: 'Bearer',
    id_token: idToken({
      iss: `${kcUrl}${REALM}`, aud: CLIENT.id, azp: CLIENT.id, sub, exp: t + 300, iat: t, auth_time: authTime, nonce, sid,
      email: PEOPLE[sub]?.email, given_name: sub
    })
  };
}

function fakeKeycloak(req, res) {
  let raw = '';
  req.on('data', (c) => (raw += c));
  req.on('end', () => {
    const json = (status, body) => {
      res.writeHead(status, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify(body));
    };
    const path = new URL(req.url, 'http://x').pathname;
    if (path === `${REALM}/protocol/openid-connect/certs`) return json(200, { keys: [jwk] });
    const form = new URLSearchParams(raw);
    kcCalls.push({ path, grant: form.get('grant_type'), refresh: form.get('refresh_token') });
    if (form.get('client_id') !== CLIENT.id || form.get('client_secret') !== CLIENT.secret) return json(401, { error: 'unauthorized_client' });
    if (path === `${REALM}/protocol/openid-connect/logout`) {
      const rt = refreshTokens.get(form.get('refresh_token'));
      if (rt) for (const other of refreshTokens.values()) if (other.sid === rt.sid) other.ended = true;
      res.writeHead(204);
      return res.end();
    }
    if (path !== `${REALM}/protocol/openid-connect/token`) return json(404, {});
    if (form.get('grant_type') === 'authorization_code') {
      const code = codes.get(form.get('code'));
      codes.delete(form.get('code'));
      if (!code || code.redirectUri !== form.get('redirect_uri') || pkceChallenge(form.get('code_verifier') ?? '') !== code.challenge) {
        return json(400, { error: 'invalid_grant' });
      }
      return json(200, issue(code.sub, code));
    }
    if (form.get('grant_type') === 'refresh_token') {
      const rt = refreshTokens.get(form.get('refresh_token'));
      if (!rt || rt.used || rt.ended) return json(400, { error: 'invalid_grant', error_description: 'Token is not active' });
      rt.used = true;
      return json(200, issue(rt.sub, { sid: rt.sid, authTime: rt.authTime }));
    }
    return json(400, { error: 'unsupported_grant_type' });
  });
}

// ---------------------------------------------------------------- fake Fineract

const savingsOption = (id, clientId = 2) => ({ accountId: id, accountNo: String(id).padStart(9, '0'), accountType: { id: 2 }, clientId, officeId: 1 });

function fakeFineract(req, res) {
  let raw = '';
  req.on('data', (c) => (raw += c));
  req.on('end', () => {
    const path = req.url.replace('/fineract-provider/api/v1/', '');
    const token = req.headers.authorization?.replace('Bearer ', '');
    calls.push({ method: req.method, path, token, body: raw ? JSON.parse(raw) : null, idempotency: req.headers['idempotency-key'] });
    const json = (status, body) => {
      res.writeHead(status, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify(body));
    };
    const held = accessTokens.get(token);
    if (!held || held.exp < clock()) return json(401, {});
    const person = PEOPLE[held.sub];
    if (!person?.clientId) return json(403, {}); // staff may not use self-service paths
    const clientId = person.clientId;
    // Like Fineract on PostgreSQL: the list fails, so the server finds the record through the customer's accounts.
    if (path === 'self/clients') return json(500, { developerMessage: 'operator does not exist: bigint = character varying' });
    if (path === `self/clients/${clientId}`) return json(200, { id: clientId, displayName: person.name, officeName: 'Yaba', accountNo: '00000000' + clientId });
    if (path === `self/clients/${clientId}/accounts`) {
      return json(200, {
        savingsAccounts: [
          { id: 3, accountNo: '000000003', productName: 'Everyday', status: { value: 'Active', active: true }, accountBalance: 1000, currency: { code: 'NGN' } },
          { id: 4, accountNo: '000000004', productName: 'Goal', status: { value: 'Active', active: true }, accountBalance: 50, currency: { code: 'NGN' } }
        ],
        loanAccounts: []
      });
    }
    if (path.startsWith('self/savingsaccounts/3')) return json(200, { id: 3, accountNo: '000000003', status: { active: true }, summary: { accountBalance: 1000 }, transactions: [] });
    if (path.startsWith('self/savingsaccounts/')) return json(404, {});
    if (path === 'self/accounttransfers/template') return json(200, { fromAccountOptions: [savingsOption(3, clientId), savingsOption(4, clientId)], toAccountOptions: [savingsOption(3, clientId), savingsOption(4, clientId)] });
    if (path === 'self/accounttransfers/template?type=tpt') return json(200, { toAccountOptions: [savingsOption(9, 5)] });
    if (path === 'self/beneficiaries/tpt') return json(200, [{ id: 1, name: 'Supplier', accountNumber: '000000009', transferLimit: 500 }]);
    if (path.startsWith('self/accounttransfers') && req.method === 'POST') {
      const body = JSON.parse(raw);
      if (Number(body.transferAmount) > 1000) return json(403, { errors: [{ userMessageGlobalisationCode: 'error.msg.savingsaccount.transaction.insufficient.account.balance' }] });
      return json(200, { resourceId: 41 });
    }
    return json(404, {});
  });
}

// ---------------------------------------------------------------- fake hub and compliance service

const serviceCalls = [];
function fakeServices(req, res) {
  let raw = '';
  req.on('data', (c) => (raw += c));
  req.on('end', () => {
    const url = new URL(req.url, 'http://x');
    const body = raw ? JSON.parse(raw) : null;
    serviceCalls.push({ method: req.method, path: url.pathname, body, key: req.headers.authorization, tenant: req.headers['x-xmylo-tenant'] });
    const json = (status, b) => {
      res.writeHead(status, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify(b));
    };
    const path = url.pathname;
    if (path === '/compliance/internal/transfers/assess') {
      if (body.clientId === 14) return json(200, { decision: 'hold', code: 'DAILY_LIMIT', message: 'This is over your Tier 1 daily limit of ₦50,000.' });
      return json(200, { decision: 'allow', assessmentId: `as-${randomUUID()}` });
    }
    if (path.startsWith('/compliance/internal/transfers/')) return json(200, { ok: true });
    let m;
    if ((m = /^\/hub\/internal\/customers\/(\d+)\/restricted$/.exec(path))) return json(200, { accountIds: m[1] === '16' ? [4] : [] });
    if (path === '/hub/internal/onboarding/start') {
      if (!body.bvn && !body.nin) return json(400, { error: 'Enter your BVN, your NIN or both.', code: 'INVALID', field: 'bvn' });
      return json(200, { ok: true, applicationId: randomUUID(), sentTo: '0803•••0401', verified: ['bvn'] });
    }
    if ((m = /^\/hub\/internal\/customers\/(\d+)\/transfers$/.exec(path))) {
      return json(200, { reference: 'XMY261222000001', kind: 'transfer', status: 'successful', amount: body.amount, fee: 26.88, to: { name: 'TOLA ADE', bank: 'GTBank', accountNo: body.accountNumber } });
    }
    if ((m = /^\/hub\/internal\/customers\/(\d+)\/bills$/.exec(path))) return json(200, { reference: 'XMY261222000002', kind: 'bill', status: 'successful', amount: body.amount, token: '1234-5678-9012-3456-7890' });
    if (path === '/hub/internal/banks') return json(200, { banks: [{ code: '058', name: 'GTBank' }], rails: [{ name: 'simulator', mode: 'simulator' }] });
    return json(404, { error: 'Not found.' });
  });
}

// ---------------------------------------------------------------- servers

let bank;
let services;
let keycloak;
let app;
let appUrl;
let store;

async function start(server) {
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  return `http://127.0.0.1:${server.address().port}`;
}

before(async () => {
  bank = http.createServer(fakeFineract);
  const bankUrl = await start(bank);
  keycloak = http.createServer(fakeKeycloak);
  kcUrl = await start(keycloak);
  services = http.createServer(fakeServices);
  const servicesUrl = await start(services);
  store = openSecurityStore({ file: ':memory:', pepper: 'p'.repeat(40), now: clock });
  app = createServer(
    {
      host: '127.0.0.1',
      port: 0,
      fineractUrl: `${bankUrl}/fineract-provider/api/v1/`,
      tenant: 'default',
      allowSelfSigned: false,
      secureCookie: false,
      trustProxy: false,
      idleMs: 600_000,
      absoluteMs: 3_600_000,
      staticDir: '/nonexistent',
      publicUrl: PUBLIC_URL,
      oidc: { issuer: `${kcUrl}${REALM}`, clientId: CLIENT.id, clientSecret: CLIENT.secret },
      hub: { url: `${servicesUrl}/hub/`, key: 'hub-key' },
      compliance: { url: `${servicesUrl}/compliance/`, key: 'compliance-key' }
    },
    {
      log: () => {},
      limits: { open: 100_000, sensitive: 100_000, session: 100_000, ip: 100_000 }, // every test comes from one address
      mailer: { send: async (m) => void outbox.push(m) },
      now: () => new Date(clock()),
      store,
      oidc: createOidc({ issuer: `${kcUrl}${REALM}`, clientId: CLIENT.id, clientSecret: CLIENT.secret, now: clock })
    }
  );
  appUrl = await start(app);
});

after(() => {
  app.close();
  bank.close();
  services.close();
  keycloak.close();
  store.close();
});

// ---------------------------------------------------------------- a browser

function browser() {
  const jar = new Map();
  async function call(method, path, body, headers = {}) {
    const res = await fetch(appUrl + path, {
      method,
      redirect: 'manual',
      headers: {
        'X-Requested-With': 'xmylo',
        ...(body ? { 'Content-Type': 'application/json' } : {}),
        ...(jar.size ? { Cookie: [...jar].map(([k, v]) => `${k}=${v}`).join('; ') } : {}),
        ...headers
      },
      body: body ? JSON.stringify(body) : undefined
    });
    for (const set of res.headers.getSetCookie()) {
      const [pair] = set.split(';');
      const [name, value] = pair.split('=');
      if (/Max-Age=0/.test(set)) jar.delete(name);
      else jar.set(name, value);
    }
    return { status: res.status, body: await res.json().catch(() => null), headers: res.headers };
  }
  /** Goes to Keycloak and back. `as` decides who signs in on the Keycloak page. */
  async function keycloakRound(path, as, { authTime = Math.floor(clock() / 1000) } = {}) {
    const start = await call('GET', path);
    assert.equal(start.status, 303);
    const to = new URL(start.headers.get('location'));
    assert.equal(to.origin + to.pathname, `${kcUrl}${REALM}/protocol/openid-connect/auth`);
    assert.equal(to.searchParams.get('code_challenge_method'), 'S256');
    assert.equal(to.searchParams.get('prompt'), 'login');
    const code = randomUUID();
    codes.set(code, {
      sub: as, nonce: to.searchParams.get('nonce'), challenge: to.searchParams.get('code_challenge'),
      redirectUri: to.searchParams.get('redirect_uri'), authTime
    });
    const extra = to.searchParams.get('kc_action') ? '&kc_action_status=success' : '';
    const back = await call('GET', `/api/auth/callback?state=${to.searchParams.get('state')}&code=${code}${extra}`);
    return { start, to, back };
  }
  return { call, keycloakRound, jar };
}

async function signedIn(as = 'ada') {
  const b = browser();
  const { back } = await b.keycloakRound('/api/auth/login', as);
  assert.equal(back.status, 303);
  assert.equal(back.headers.get('location'), '/');
  return b;
}

const transferTo = (extra = {}) => ({ requestId: randomUUID(), kind: 'own', fromAccountId: 4, toAccountId: 3, toKind: 'savings', amount: '20', narration: 'x', ...extra });
const transferPosts = () => calls.filter((c) => c.method === 'POST' && c.path.startsWith('self/accounttransfers')).length;

// ---------------------------------------------------------------- a software authenticator (stands in for a fingerprint reader)

function cbor(value) {
  const head = (major, n) => {
    if (n < 24) return Buffer.from([(major << 5) | n]);
    if (n < 256) return Buffer.from([(major << 5) | 24, n]);
    const b = Buffer.alloc(3);
    b[0] = (major << 5) | 25;
    b.writeUInt16BE(n, 1);
    return b;
  };
  if (typeof value === 'number') return value >= 0 ? head(0, value) : head(1, -1 - value);
  if (typeof value === 'string') return Buffer.concat([head(3, Buffer.byteLength(value)), Buffer.from(value)]);
  if (Buffer.isBuffer(value)) return Buffer.concat([head(2, value.length), value]);
  if (value instanceof Map) return Buffer.concat([head(5, value.size), ...[...value].flatMap(([k, v]) => [cbor(k), cbor(v)])]);
  throw new Error('not encodable');
}

function authenticator({ rpId = 'localhost', origin = ORIGIN, verified = true } = {}) {
  const keys = generateKeyPairSync('ec', { namedCurve: 'P-256' });
  const id = randomBytes(16);
  const { x, y } = keys.publicKey.export({ format: 'jwk' });
  let count = 0;
  const rpHash = createHash('sha256').update(rpId).digest();
  const flags = (attested) => (verified ? 0x05 : 0x01) | (attested ? 0x40 : 0);
  const counter = () => {
    const b = Buffer.alloc(4);
    b.writeUInt32BE(++count);
    return b;
  };
  const b64 = (b) => Buffer.from(b).toString('base64url');
  return {
    id: b64(id),
    create(options) {
      const cose = cbor(new Map([[1, 2], [3, -7], [-1, 1], [-2, Buffer.from(x, 'base64url')], [-3, Buffer.from(y, 'base64url')]]));
      const len = Buffer.alloc(2);
      len.writeUInt16BE(id.length);
      const authData = Buffer.concat([rpHash, Buffer.from([flags(true)]), counter(), Buffer.alloc(16), len, id, cose]);
      return {
        id: b64(id), rawId: b64(id), type: 'public-key',
        response: {
          clientDataJSON: b64(JSON.stringify({ type: 'webauthn.create', challenge: options.challenge, origin, crossOrigin: false })),
          attestationObject: b64(cbor(new Map([['fmt', 'none'], ['attStmt', new Map()], ['authData', authData]])))
        }
      };
    },
    get(options) {
      const clientData = Buffer.from(JSON.stringify({ type: 'webauthn.get', challenge: options.challenge, origin, crossOrigin: false }));
      const authData = Buffer.concat([rpHash, Buffer.from([flags(false)]), counter()]);
      const signature = sign('sha256', Buffer.concat([authData, createHash('sha256').update(clientData).digest()]), keys.privateKey);
      return {
        id: b64(id), rawId: b64(id), type: 'public-key',
        response: { clientDataJSON: b64(clientData), authenticatorData: b64(authData), signature: b64(signature) }
      };
    }
  };
}

/** Signs in; sets the PIN unless an earlier test already did (customers keep their PIN between sign-ins). */
async function withPin(as, pin = '2580') {
  const b = await signedIn(as);
  if (!(await b.call('GET', '/api/security')).body.pin.set) assert.equal((await b.call('POST', '/api/pin', { pin })).status, 200);
  return b;
}

// ================================================================ sign-in

test('sign-in goes through Keycloak with PKCE and ends with an httpOnly, SameSite=Strict session cookie', async () => {
  const b = browser();
  const { start, to, back } = await b.keycloakRound('/api/auth/login?return=/transfer', 'ada');
  assert.match(start.headers.get('set-cookie'), /xmylo_login=.*HttpOnly; SameSite=Lax/);
  assert.equal(to.searchParams.get('redirect_uri'), `${PUBLIC_URL}/api/auth/callback`);
  assert.equal(to.searchParams.get('client_id'), CLIENT.id);
  assert.equal(back.status, 303);
  assert.equal(back.headers.get('location'), '/transfer');
  const sid = back.headers.getSetCookie().find((c) => c.startsWith('xmylo_sid='));
  assert.match(sid, /HttpOnly; SameSite=Strict/);
  const session = await b.call('GET', '/api/session');
  assert.equal(session.status, 200);
  assert.deepEqual(session.body.customer, { name: 'Ada Obi', username: 'ada', loginName: 'ada' });
  assert.equal(session.body.security.pinSet, false);
  assert.ok(!JSON.stringify(session.body).includes('at-'), 'tokens never reach the browser');
  assert.equal((await b.call('GET', '/api/overview')).status, 200);
  assert.ok(calls.at(-1).token.startsWith('at-'), 'Fineract gets the customer bearer token');
});

test('a callback without the matching sign-in in this browser is refused', async () => {
  const b = browser();
  const start = await b.call('GET', '/api/auth/login');
  const state = new URL(start.headers.get('location')).searchParams.get('state');
  const other = browser(); // a different browser (login CSRF)
  const res = await other.call('GET', `/api/auth/callback?state=${state}&code=x`);
  assert.equal(res.headers.get('location'), '/login?error=expired');
  assert.equal((await b.call('GET', `/api/auth/callback?state=${state}&code=x`)).headers.get('location'), '/login?error=expired', 'state is single use');
  assert.equal((await b.call('GET', '/api/auth/callback?state=nope&code=x')).headers.get('location'), '/login?error=expired');
});

test('return paths must stay on this site', async () => {
  for (const bad of ['//evil.example', 'https://evil.example', '/api/session', '/\\evil.example']) {
    const { back } = await browser().keycloakRound(`/api/auth/login?return=${encodeURIComponent(bad)}`, 'ada');
    assert.equal(back.headers.get('location'), '/', bad);
  }
});

test('logins with no customer record (staff) are turned away and their Keycloak session ended', async () => {
  const b = browser();
  const { back } = await b.keycloakRound('/api/auth/login', 'teller');
  assert.equal(back.headers.get('location'), '/login?error=not-customer');
  assert.ok(!b.jar.has('xmylo_sid'));
  await new Promise((r) => setTimeout(r, 50));
  assert.equal(kcCalls.at(-1).path, `${REALM}/protocol/openid-connect/logout`);
});

test('API calls need a session, and writes need the app header', async () => {
  const res = await browser().call('GET', '/api/overview');
  assert.equal(res.status, 401);
  assert.equal(res.body.error.code, 'SIGNED_OUT');
  const b = await signedIn();
  assert.equal((await b.call('POST', '/api/pin', { pin: '2580' }, { 'X-Requested-With': '' })).status, 403);
  assert.equal((await b.call('POST', '/api/pin', { pin: '2580' }, { Origin: 'https://evil.example' })).status, 403);
});

test('tokens are refreshed on the server, once, when they near expiry', async () => {
  const b = await signedIn();
  const first = calls.length;
  await b.call('GET', '/api/overview');
  const before = calls.slice(first).map((c) => c.token);
  const refreshes = kcCalls.filter((c) => c.grant === 'refresh_token').length;
  try {
    clockOffsetMs = 290_000; // the 5-minute access token has 10 seconds left
    const mark = calls.length;
    await Promise.all([b.call('GET', '/api/overview'), b.call('GET', '/api/overview'), b.call('GET', '/api/savings/3')]);
    assert.equal(kcCalls.filter((c) => c.grant === 'refresh_token').length - refreshes, 1, 'one refresh for parallel requests');
    assert.ok(calls.slice(mark).every((c) => !before.includes(c.token)), 'Fineract only sees the new token');
  } finally {
    clockOffsetMs = 0;
  }
});

test('when Keycloak ends the sign-in, the next call signs the customer out', async () => {
  const b = await signedIn();
  for (const rt of refreshTokens.values()) if (rt.sub === 'ada') rt.ended = true;
  try {
    clockOffsetMs = 299_000;
    const res = await b.call('GET', '/api/overview');
    assert.equal(res.status, 401);
    assert.equal(res.body.error.code, 'SIGNED_OUT');
  } finally {
    clockOffsetMs = 0;
  }
  assert.equal((await b.call('GET', '/api/session')).status, 401);
});

test('sign out ends the session here and in Keycloak', async () => {
  const b = await signedIn('bola');
  assert.equal((await b.call('DELETE', '/api/session')).status, 200);
  assert.equal((await b.call('GET', '/api/overview')).status, 401);
  await new Promise((r) => setTimeout(r, 50));
  assert.ok(kcCalls.some((c) => c.path.endsWith('/logout')));
});

// ================================================================ transfer PIN

test('PIN rules refuse easy PINs', () => {
  for (const bad of ['1111', '1234', '9876', '0123', '1212', '123', '12345', 'abcd', '', undefined]) assert.ok(pinProblem(bad), String(bad));
  for (const good of ['2580', '7391', '1029']) assert.equal(pinProblem(good), null, good);
  assert.equal(PIN.length, 4);
});

test('no transfer moves money until a PIN is set up', async () => {
  const b = await signedIn('chidi');
  const before = transferPosts();
  const res = await b.call('POST', '/api/transfers', { ...transferTo(), authorisation: { method: 'pin', pin: '2580' } });
  assert.equal(res.status, 403);
  assert.equal(res.body.error.code, 'PIN_REQUIRED');
  assert.equal(transferPosts(), before);
  assert.equal((await b.call('POST', '/api/pin', { pin: '1234' })).body.error.field, 'pin');
  const set = await b.call('POST', '/api/pin', { pin: '2580' });
  assert.equal(set.status, 200);
  assert.equal(set.body.pin.set, true);
  assert.match(outbox.at(-1).subject, /PIN is set/);
  assert.equal(outbox.at(-1).to, 'chidi@xmylo.test');
});

test('every transfer needs the PIN; a wrong PIN moves nothing', async () => {
  const b = await withPin('ada');
  const before = transferPosts();
  const missing = await b.call('POST', '/api/transfers', transferTo());
  assert.equal(missing.status, 422);
  const wrong = await b.call('POST', '/api/transfers', { ...transferTo(), authorisation: { method: 'pin', pin: '0000' } });
  assert.equal(wrong.status, 422);
  assert.equal(wrong.body.error.code, 'PIN_WRONG');
  assert.match(wrong.body.error.message, /1 try left/, 'the empty PIN counted too');
  assert.equal(transferPosts(), before);
  const ok = await b.call('POST', '/api/transfers', { ...transferTo(), authorisation: { method: 'pin', pin: '2580' } });
  assert.equal(ok.status, 200);
  assert.equal(transferPosts(), before + 1);
  assert.equal((await b.call('GET', '/api/security')).body.pin.triesLeft, PIN.maxAttempts, 'a right PIN resets the count');
});

test('a transfer sent twice with one reference moves money once, and a retry needs no second PIN', async () => {
  const b = await withPin('ada');
  const before = transferPosts();
  const request = { ...transferTo(), authorisation: { method: 'pin', pin: '2580' } };
  const [x, y] = await Promise.all([b.call('POST', '/api/transfers', request), b.call('POST', '/api/transfers', request)]);
  assert.equal(x.status, 200);
  assert.deepEqual(x.body, y.body);
  assert.equal(transferPosts() - before, 1);
  const sent = calls.filter((c) => c.method === 'POST' && c.path === 'self/accounttransfers').at(-1);
  assert.equal(sent.idempotency, request.requestId);
  assert.equal(sent.body.transferAmount, '20.00');
  assert.equal(sent.body.transferDate, fineractToday());
  const retry = await b.call('POST', '/api/transfers', { ...request, authorisation: undefined });
  assert.deepEqual(retry.body, x.body);
});

test('three wrong PINs lock it; only a fresh Keycloak sign-in can reset it', async () => {
  const b = await withPin('dayo');
  for (let i = 0; i < PIN.maxAttempts; i++) await b.call('POST', '/api/transfers', { ...transferTo(), authorisation: { method: 'pin', pin: '9999' } });
  const locked = await b.call('POST', '/api/transfers', { ...transferTo(), authorisation: { method: 'pin', pin: '2580' } });
  assert.equal(locked.status, 423);
  assert.equal(locked.body.error.code, 'PIN_LOCKED');
  assert.ok(outbox.some((m) => m.to === 'dayo@xmylo.test' && /locked/.test(m.subject)));
  const change = await b.call('POST', '/api/pin', { pin: '7391', currentPin: '2580' });
  assert.equal(change.body.error.code, 'REAUTH_REQUIRED');

  // Someone else signing in on the Keycloak page does not count.
  const wrongPerson = await b.keycloakRound('/api/auth/login?purpose=reauth', 'ada');
  assert.equal(wrongPerson.back.headers.get('location'), '/profile?security=wrong-user');
  assert.equal((await b.call('GET', '/api/security')).body.canResetPin, false);
  // A sign-in from before the reset started does not count either.
  const stale = await b.keycloakRound('/api/auth/login?purpose=reauth', 'dayo', { authTime: Math.floor(clock() / 1000) - 600 });
  assert.equal(stale.back.headers.get('location'), '/profile?security=wrong-user');

  const { to, back } = await b.keycloakRound('/api/auth/login?purpose=reauth&return=/profile', 'dayo');
  assert.equal(to.searchParams.get('login_hint'), 'dayo');
  assert.equal(back.headers.get('location'), '/profile?security=reauthenticated');
  assert.equal((await b.call('GET', '/api/security')).body.canResetPin, true);
  assert.equal((await b.call('POST', '/api/pin', { pin: '7391' })).status, 200);
  assert.equal((await b.call('GET', '/api/security')).body.canResetPin, false, 'one reset per sign-in');
  const ok = await b.call('POST', '/api/transfers', { ...transferTo(), authorisation: { method: 'pin', pin: '7391' } });
  assert.equal(ok.status, 200);
});

test('changing the PIN needs the current PIN', async () => {
  const b = await withPin('bola');
  assert.equal((await b.call('POST', '/api/pin', { pin: '7391' })).body.error.code, 'REAUTH_REQUIRED');
  assert.equal((await b.call('POST', '/api/pin', { pin: '7391', currentPin: '1111' })).body.error.code, 'PIN_WRONG');
  assert.equal((await b.call('POST', '/api/pin', { pin: '7391', currentPin: '2580' })).status, 200);
  assert.match(outbox.at(-1).subject, /PIN was changed/);
});

test('parallel guesses cannot get more than three PIN checks', async () => {
  const s = openSecurityStore({ file: ':memory:', pepper: 'q'.repeat(40) });
  await s.setPin('x', '2580');
  const results = await Promise.all(['1000', '1001', '1002', '1003', '1004', '2580'].map((p) => s.checkPin('x', p)));
  assert.ok(results.filter((r) => r.reason === 'wrong' || r.ok || r.justLocked).length <= PIN.maxAttempts);
  assert.equal(s.pinStatus('x').locked, true);
  s.close();
});

// ================================================================ biometrics

test('a device can be registered for fingerprint / face approval only with the PIN', async () => {
  const b = await withPin('emeka');
  const device = authenticator();
  assert.equal((await b.call('POST', '/api/biometrics/options', { pin: '1111' })).body.error.code, 'PIN_WRONG');
  const options = await b.call('POST', '/api/biometrics/options', { pin: '2580' });
  assert.equal(options.status, 200);
  assert.equal(options.body.rp.id, 'localhost');
  assert.equal(options.body.authenticatorSelection.userVerification, 'required');
  assert.equal(options.body.authenticatorSelection.authenticatorAttachment, 'platform');
  const added = await b.call('POST', '/api/biometrics', { credential: device.create(options.body), label: 'Emeka phone' });
  assert.equal(added.status, 200);
  assert.equal(added.body.biometrics.length, 1);
  assert.equal(added.body.biometrics[0].label, 'Emeka phone');
  assert.match(outbox.at(-1).subject, /device can now approve/);
  // The registration challenge is single use.
  assert.equal((await b.call('POST', '/api/biometrics', { credential: device.create(options.body) })).status, 422);
});

test('a key from another site or without a fingerprint / face check is refused', async () => {
  const b = await withPin('emeka');
  for (const device of [authenticator({ rpId: 'evil.example' }), authenticator({ origin: 'https://evil.example' }), authenticator({ verified: false })]) {
    const options = await b.call('POST', '/api/biometrics/options', { pin: '2580' });
    const res = await b.call('POST', '/api/biometrics', { credential: device.create(options.body) });
    assert.equal(res.status, 422);
    assert.equal(res.body.error.code, 'BIOMETRIC_RETRY');
  }
});

test('a biometric approval works once, for the exact transfer it was asked for', async () => {
  const b = await withPin('emeka');
  const device = authenticator();
  const options = await b.call('POST', '/api/biometrics/options', { pin: '2580' });
  await b.call('POST', '/api/biometrics', { credential: device.create(options.body) });

  const transfer = transferTo({ amount: '30' });
  const challenge = await b.call('POST', '/api/transfers/challenge', transfer);
  assert.equal(challenge.status, 200);
  assert.ok(challenge.body.allowCredentials.some((c) => c.id === device.id));
  const before = transferPosts();

  // The same approval for a bigger amount is refused, and uses up the prompt.
  const changed = await b.call('POST', '/api/transfers', { ...transfer, amount: '900', authorisation: { method: 'biometric', credential: device.get(challenge.body) } });
  assert.equal(changed.status, 422);
  assert.equal(changed.body.error.code, 'BIOMETRIC_RETRY');
  assert.equal(transferPosts(), before);

  const again = await b.call('POST', '/api/transfers/challenge', transfer);
  const approval = device.get(again.body);
  const ok = await b.call('POST', '/api/transfers', { ...transfer, authorisation: { method: 'biometric', credential: approval } });
  assert.equal(ok.status, 200);
  assert.equal(transferPosts(), before + 1);

  // Replaying the approval for a new transfer fails.
  const replay = await b.call('POST', '/api/transfers', { ...transferTo({ amount: '30' }), authorisation: { method: 'biometric', credential: approval } });
  assert.equal(replay.status, 422);
  assert.equal(transferPosts(), before + 1);
});

test('a device can be removed and then no longer approves transfers', async () => {
  const b = await withPin('emeka');
  const list = (await b.call('GET', '/api/security')).body.biometrics;
  for (const k of list) assert.equal((await b.call('DELETE', `/api/biometrics/${k.id}`)).status, 200);
  const challenge = await b.call('POST', '/api/transfers/challenge', transferTo());
  assert.equal(challenge.body.error.code, 'NO_BIOMETRICS');
});

// ================================================================ transfers and accounts

test('another customer account is not found', async () => {
  const b = await signedIn();
  assert.equal((await b.call('GET', '/api/savings/3')).status, 200);
  assert.equal((await b.call('GET', '/api/savings/5')).status, 404);
});

test('transfers only leave the customer own accounts and only reach listed targets', async () => {
  const b = await withPin('ada');
  const pin = { authorisation: { method: 'pin', pin: '2580' } };
  const base = { kind: 'own', toAccountId: 3, toKind: 'savings', amount: '10', ...pin };
  const id = () => randomUUID();
  assert.equal((await b.call('POST', '/api/transfers', { ...base, requestId: id(), fromAccountId: 9 })).status, 400);
  assert.equal((await b.call('POST', '/api/transfers', { ...base, requestId: id(), fromAccountId: 3 })).status, 400, 'same account');
  assert.equal((await b.call('POST', '/api/transfers', { ...base, requestId: id(), fromAccountId: 4, kind: 'beneficiary', toAccountId: 77 })).status, 400);
  assert.equal((await b.call('POST', '/api/transfers', { ...base, requestId: id(), fromAccountId: 4, amount: '-5' })).status, 400);
  assert.equal((await b.call('POST', '/api/transfers', { ...base, requestId: id(), fromAccountId: 4, amount: '1.234' })).status, 400);
  assert.equal((await b.call('POST', '/api/transfers', { ...base, requestId: 'not-a-uuid', fromAccountId: 4 })).status, 400);
});

test('bank rule failures come back as plain language', async () => {
  const b = await withPin('ada');
  const res = await b.call('POST', '/api/transfers', { ...transferTo({ fromAccountId: 3, toAccountId: 4, amount: '5000' }), authorisation: { method: 'pin', pin: '2580' } });
  assert.equal(res.status, 422);
  assert.match(res.body.error.message, /enough money/);
});

test('account actions (password, authenticator) go to Keycloak and come back to the profile', async () => {
  const b = await signedIn('bola');
  const { to, back } = await b.keycloakRound('/api/auth/login?purpose=password', 'bola');
  assert.equal(to.searchParams.get('kc_action'), 'UPDATE_PASSWORD');
  assert.equal(back.headers.get('location'), '/profile?security=password-changed');
  const totp = await b.keycloakRound('/api/auth/login?purpose=authenticator', 'bola');
  assert.equal(totp.to.searchParams.get('kc_action'), 'CONFIGURE_TOTP');
  assert.ok(LIMITS.reauthMs > 0);
});

// ================================================================ hub: other banks, bills, account opening, KYC limits

test('a transfer to another bank needs the PIN, then goes to the hub with this bank\'s key', async () => {
  const b = await withPin('hauwa');
  const pay = { requestId: randomUUID(), kind: 'external', fromAccountId: 3, bankCode: '058', accountNumber: '0123456781', amount: '1500', narration: 'Rent' };
  const before = serviceCalls.length;
  const noPin = await b.call('POST', '/api/payments', { ...pay, authorisation: { method: 'pin', pin: '0000' } });
  assert.equal(noPin.status, 422);
  assert.equal(noPin.body.error.code, 'PIN_WRONG');
  assert.equal(serviceCalls.slice(before).filter((c) => c.path.endsWith('/transfers')).length, 0, 'nothing reaches the hub without the PIN');
  const ok = await b.call('POST', '/api/payments', { ...pay, authorisation: { method: 'pin', pin: '2580' } });
  assert.equal(ok.status, 200);
  assert.equal(ok.body.status, 'successful');
  const sent = serviceCalls.at(-1);
  assert.equal(sent.path, '/hub/internal/customers/18/transfers');
  assert.equal(sent.key, 'Bearer hub-key');
  assert.equal(sent.tenant, 'default');
  assert.deepEqual([sent.body.bankCode, sent.body.accountNumber, sent.body.amount, sent.body.fromAccountId], ['058', '0123456781', 1500, 3]);
  const bill = await b.call('POST', '/api/payments', {
    requestId: randomUUID(), kind: 'bill', fromAccountId: 3, category: 'electricity', billerId: 'sim-ikedc-pre', itemId: 'any', customerId: '45012345671', amount: '5000',
    authorisation: { method: 'pin', pin: '2580' }
  });
  assert.equal(bill.body.token, '1234-5678-9012-3456-7890');
});

test('transfers inside the bank respect KYC-tier limits from the compliance service', async () => {
  const b = await withPin('fola');
  const posts = transferPosts();
  const res = await b.call('POST', '/api/transfers', { ...transferTo(), authorisation: { method: 'pin', pin: '2580' } });
  assert.equal(res.status, 409);
  assert.equal(res.body.error.code, 'DAILY_LIMIT');
  assert.match(res.body.error.message, /Tier 1/);
  assert.equal(transferPosts(), posts, 'Fineract is not asked');
  const ada = await withPin('ada');
  assert.equal((await ada.call('POST', '/api/transfers', { ...transferTo(), authorisation: { method: 'pin', pin: '2580' } })).status, 200);
  assert.ok(serviceCalls.some((c) => c.path.endsWith('/confirm')), 'the limit use is confirmed');
});

test('a joint account is not offered for transfers on one signature', async () => {
  const b = await signedIn('gbenga');
  const options = await b.call('GET', '/api/transfers/options');
  assert.deepEqual(options.body.from.map((a) => a.id), [3]);
});

test('opening an account needs no session; the hub\'s field errors come back as they are', async () => {
  const b = browser();
  const bad = await b.call('POST', '/api/open/start', {});
  assert.equal(bad.status, 400);
  assert.deepEqual(bad.body.error, { message: 'Enter your BVN, your NIN or both.', code: 'INVALID', field: 'bvn' });
  const ok = await b.call('POST', '/api/open/start', { bvn: '22233344401' });
  assert.equal(ok.body.sentTo, '0803•••0401');
  assert.equal(serviceCalls.at(-1).body.ip, '127.0.0.1');
  assert.equal((await b.call('GET', '/api/banks')).status, 401, 'the rest needs a session');
});
