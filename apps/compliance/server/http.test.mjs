import { test } from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import { createHandler, loadConfig, tenantKey } from './index.mjs';
import { openStore } from './store.mjs';

const API = 'a'.repeat(48);
const HOOK = 'h'.repeat(48);

async function serve() {
  const hooks = [];
  const bank = (name) => ({
    store: openStore({ file: ':memory:', dataKey: tenantKey('d'.repeat(48), name) }),
    engine: {
      standing: async (id) => ({ clientId: id, bank: name }),
      onHook: (e) => (hooks.push([name, e]), Number(e.body.clientId)),
      status: () => ({ provider: 'Simulator' })
    }
  });
  const banks = new Map([['bank-a', bank('bank-a')], ['bank-b', bank('bank-b')]]);
  const server = http.createServer(createHandler({ banks, apiKey: API, hookKey: HOOK, log: () => {} }));
  await new Promise((r) => server.listen(0, '127.0.0.1', r));
  const base = `http://127.0.0.1:${server.address().port}`;
  return { base, banks, hooks, close: () => new Promise((r) => server.close(r)) };
}

test('each bank needs its own key; a key for one bank never opens another', async () => {
  const s = await serve();
  try {
    const get = (tenant, key) => fetch(`${s.base}/internal/customers/7/standing`, { headers: { 'X-Xmylo-Tenant': tenant, Authorization: `Bearer ${key}` } });
    const ok = await get('bank-a', tenantKey(API, 'bank-a'));
    assert.equal(ok.status, 200);
    assert.deepEqual(await ok.json(), { clientId: 7, bank: 'bank-a' });
    assert.equal((await get('bank-b', tenantKey(API, 'bank-a'))).status, 401, "bank A's key for bank B");
    assert.equal((await get('bank-a', API)).status, 401, 'the master key itself is not a bank key');
    assert.equal((await get('bank-c', tenantKey(API, 'bank-c'))).status, 401, 'unknown bank');
    assert.equal((await get('', tenantKey(API, 'bank-a'))).status, 401);
  } finally {
    await s.close();
  }
});

test('webhooks: per-bank key in the path, tenant header must agree', async () => {
  const s = await serve();
  try {
    const hook = (tenant, key, header = tenant) =>
      fetch(`${s.base}/hooks/fineract/${tenant}/${key}/`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', 'Fineract-Platform-TenantId': header, 'X-Fineract-Entity': 'CLIENT', 'X-Fineract-Action': 'CREATE' },
        body: JSON.stringify({ clientId: 12 })
      });
    assert.equal((await hook('bank-a', tenantKey(HOOK, 'bank-a').slice(0, 40))).status, 202);
    assert.equal((await hook('bank-b', tenantKey(HOOK, 'bank-a').slice(0, 40))).status, 401);
    assert.equal((await hook('bank-a', tenantKey(HOOK, 'bank-a').slice(0, 40), 'bank-b')).status, 400);
    assert.deepEqual(s.hooks.map(([b, e]) => [b, e.entity, e.body.clientId]), [['bank-a', 'CLIENT', 12]]);
  } finally {
    await s.close();
  }
});

test('audit events land in the calling bank only', async () => {
  const s = await serve();
  try {
    const res = await fetch(`${s.base}/internal/events`, {
      method: 'POST',
      headers: { 'X-Xmylo-Tenant': 'bank-b', Authorization: `Bearer ${tenantKey(API, 'bank-b')}`, 'Content-Type': 'application/json' },
      body: JSON.stringify({ type: 'signin_new_device', actor: 'bola', clientId: 3, detail: { browser: 'Firefox' } })
    });
    assert.equal(res.status, 200);
    assert.equal(s.banks.get('bank-b').store.recentEvents(3).length, 1);
    assert.equal(s.banks.get('bank-a').store.recentEvents(3).length, 0);
    const bad = await fetch(`${s.base}/internal/events`, {
      method: 'POST',
      headers: { 'X-Xmylo-Tenant': 'bank-b', Authorization: `Bearer ${tenantKey(API, 'bank-b')}`, 'Content-Type': 'text/plain' },
      body: '{}'
    });
    assert.equal(bad.status, 415);
  } finally {
    await s.close();
  }
});

test('configuration', () => {
  const env = { XMYLO_COMPLIANCE_CLIENT_SECRET: 's', XMYLO_COMPLIANCE_API_KEY: API, XMYLO_COMPLIANCE_HOOK_KEY: HOOK, XMYLO_COMPLIANCE_DATA_KEY: 'd'.repeat(40) };
  assert.deepEqual(loadConfig(env).providers.screening, ['simulator']);
  const keyed = { ...env, PREMBLY_API_KEY: 'test_sk_x', KORAPAY_SECRET_KEY: 'sk_test_x', QOREID_CLIENT_ID: 'c', QOREID_SECRET: 's' };
  assert.deepEqual(loadConfig(keyed).providers, { identity: ['prembly', 'qoreid', 'korapay'], screening: ['prembly', 'qoreid'], liveness: ['prembly'], face: ['prembly', 'qoreid'] });
  assert.deepEqual(loadConfig({ ...keyed, XMYLO_IDENTITY_PROVIDER: 'qoreid,prembly' }).providers.identity, ['qoreid', 'prembly']);
  assert.throws(() => loadConfig({ ...env, XMYLO_SCREENING_PROVIDER: 'prembly' }), /keys are not set/);
  assert.throws(() => loadConfig({ ...keyed, XMYLO_LIVENESS_PROVIDER: 'qoreid' }), /not one of/);
  assert.throws(() => loadConfig({ ...env, XMYLO_REQUIRE_LIVE_PROVIDERS: 'true' }), /simulator/);
  assert.deepEqual(loadConfig({ ...env, XMYLO_TENANTS: 'default, bankb' }).tenants, ['default', 'bankb']);
  assert.throws(() => loadConfig({ ...env, XMYLO_TENANTS: 'Bank A' }), /not a valid tenant/);
  assert.throws(() => loadConfig({ ...env, XMYLO_COMPLIANCE_API_KEY: '' }), /XMYLO_COMPLIANCE_API_KEY/);
  assert.throws(() => loadConfig({ ...env, XMYLO_COMPLIANCE_POLICY: '{' }), /not valid JSON/);
});
