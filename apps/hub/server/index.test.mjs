import { test } from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import { createHandler, tenantKey, loadConfig, buildRails } from './index.mjs';
import { ClientError } from './errors.mjs';
import { openStore } from './store.mjs';
import { createRouter } from './payments/router.mjs';
import { createSimulatorRail } from './payments/rails.mjs';

async function serve(handler) {
  const server = http.createServer(handler);
  await new Promise((r) => server.listen(0, '127.0.0.1', r));
  const base = `http://127.0.0.1:${server.address().port}`;
  return { base, close: () => new Promise((r) => server.close(r)) };
}

test('internal routes need the bank key; errors come back with a code and field', async () => {
  const bank = {
    store: openStore({ file: ':memory:', dataKey: 'd'.repeat(40) }),
    router: createRouter({ rails: [createSimulatorRail()] }),
    bills: { name: 'simulator' },
    onboarding: { start: async ({ bvn }) => { if (!bvn) throw new ClientError(400, 'Enter your BVN.', { field: 'bvn', code: 'INVALID' }); return { ok: true }; } },
    mandates: { restrictedOwnAccounts: () => [7] },
    payments: { transfer: async () => ({ reference: 'XMY1' }), view: (p) => p, staffView: (p) => p }
  };
  const staffSeen = [];
  const { base, close } = await serve(createHandler({
    banks: new Map([['default', bank]]), apiKey: 'a'.repeat(40), hookKey: 'h'.repeat(40), log: () => {},
    staffAccess: async () => ({ roles: ['Branch Teller'], can: (...p) => p.includes('READ_AUDIT') }),
    verifyStaff: async (auth) => { if (auth !== 'Bearer staff') throw new ClientError(401, 'Sign in again.'); staffSeen.push(auth); return { preferred_username: 'xmylo.teller' }; }
  }));
  const key = tenantKey('a'.repeat(40), 'default');
  const call = (path, body, headers = {}) => fetch(base + path, { method: body ? 'POST' : 'GET', headers: { 'Content-Type': 'application/json', 'X-Xmylo-Tenant': 'default', Authorization: `Bearer ${key}`, ...headers }, body: body ? JSON.stringify(body) : undefined });
  try {
    assert.equal((await call('/internal/onboarding/start', {}, { Authorization: 'Bearer wrong' })).status, 401);
    assert.equal((await call('/internal/onboarding/start', {}, { 'X-Xmylo-Tenant': 'other' })).status, 401);
    const bad = await call('/internal/onboarding/start', {});
    assert.equal(bad.status, 400);
    assert.deepEqual(await bad.json(), { error: 'Enter your BVN.', code: 'INVALID', field: 'bvn' });
    assert.deepEqual(await (await call('/internal/onboarding/start', { bvn: '1' })).json(), { ok: true });
    const joint = await call('/internal/customers/3/transfers', { fromAccountId: 7 });
    assert.equal((await joint.json()).code, 'NEEDS_SIGNATORIES');
    assert.equal((await call('/staff/payments', null, { Authorization: 'Bearer nope' })).status, 401);
    assert.deepEqual(await (await call('/staff/payments', null, { Authorization: 'Bearer staff' })).json(), { payments: [] });
    assert.equal((await call('/staff/identity/lookup', { bvn: '1' }, { Authorization: 'Bearer staff' })).status, 403, 'a role without the permission is refused');
    assert.equal((await fetch(`${base}/nip/default/inward`, { method: 'POST', headers: { Authorization: `Bearer ${key}`, 'Content-Type': 'application/json' }, body: '{}' })).status, 401, 'the internet banking key is not the NIP key');
    assert.equal((await call('/nowhere')).status, 404);
  } finally {
    await close();
  }
});

test('configuration: rails need their keys; the simulator needs none', () => {
  const env = { XMYLO_HUB_CLIENT_SECRET: 's', XMYLO_HUB_API_KEY: 'a', XMYLO_HUB_HOOK_KEY: 'h', XMYLO_HUB_DATA_KEY: 'd', XMYLO_HUB_COMPLIANCE_KEY: 'c' };
  const config = loadConfig(env);
  assert.deepEqual(config.rails, ['simulator']);
  assert.equal(config.compliance.keys.default, 'c');
  assert.equal(buildRails(config)[0].mode, 'simulator');
  assert.throws(() => buildRails(loadConfig({ ...env, XMYLO_TRANSFER_RAILS: 'paystack' })), /PAYSTACK_SECRET_KEY/);
  assert.throws(() => buildRails(loadConfig({ ...env, XMYLO_TRANSFER_RAILS: 'korapay', KORAPAY_SECRET_KEY: 'sk_test_x' })), /KORAPAY_PAYOUT_EMAIL/);
  assert.throws(() => buildRails(loadConfig({ ...env, XMYLO_TRANSFER_RAILS: 'nip', XMYLO_NIP_URL: 'http://x' })), /institution code/);
  assert.deepEqual(buildRails(loadConfig({ ...env, XMYLO_TRANSFER_RAILS: 'paystack, flutterwave', PAYSTACK_SECRET_KEY: 'sk_test_p', FLUTTERWAVE_SECRET_KEY: 'FLWSECK_TEST-x' })).map((r) => r.name), ['paystack', 'flutterwave']);
  assert.throws(() => loadConfig({ ...env, XMYLO_HUB_COMPLIANCE_KEY: '' }), /compliance key/);
});
