import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createEngine } from './engine.mjs';
import { openStore } from './store.mjs';
import { createSimulator, SIMULATED_IDS, ProviderError } from './providers.mjs';
import { CoreError } from './core.mjs';
import { CODES, DATATABLES, DECISIONS, RESULTS } from './schema.mjs';

const DATA_KEY = 'k'.repeat(40);

/** An in-memory Fineract with just what the compliance service calls. */
function fakeCore() {
  const clients = new Map();
  const identifiers = new Map();
  const accounts = new Map();
  const rows = new Map(); // `${table}/${id}` -> { values, updatedAt }
  const notes = [];
  const calls = [];
  let clock = Date.UTC(2026, 11, 12, 9, 0, 0);
  const codeIds = { [CODES.decision.name]: CODES.decision.values, [CODES.tier.name]: CODES.tier.values };
  const idOf = (code, value) => codeIds[code].indexOf(value) + 1;

  const generic = (table, id) => {
    const r = rows.get(`${table}/${id}`);
    if (!r) return { columnHeaders: [], data: [] };
    const def = Object.values(DATATABLES).find((d) => d.name === table);
    const headers = [{ columnName: 'client_id', columnDisplayType: 'INTEGER', columnValues: [] }];
    const row = [id];
    for (const c of def.columns) {
      if (c.type === 'dropdown') {
        headers.push({ columnName: `${c.code}_cd_${c.name}`, columnDisplayType: 'CODELOOKUP', columnValues: codeIds[c.code].map((v, i) => ({ id: i + 1, value: v })) });
        row.push(r.values[c.name] ? idOf(c.code, r.values[c.name]) : null);
      } else {
        headers.push({ columnName: c.name, columnDisplayType: 'STRING', columnValues: [] });
        row.push(r.values[c.name] ?? null);
      }
    }
    const d = new Date(r.updatedAt);
    const stamp = [d.getUTCFullYear(), d.getUTCMonth() + 1, d.getUTCDate(), d.getUTCHours(), d.getUTCMinutes(), d.getUTCSeconds()];
    headers.push({ columnName: 'created_at', columnDisplayType: 'DATETIME', columnValues: [] }, { columnName: 'updated_at', columnDisplayType: 'DATETIME', columnValues: [] });
    row.push(stamp, stamp);
    return { columnHeaders: headers, data: [{ row }] };
  };

  const core = {
    async get(path) {
      calls.push(['GET', path]);
      let m;
      if ((m = /^clients\/(\d+)$/.exec(path))) {
        const c = clients.get(+m[1]);
        if (!c) throw new CoreError(404, null, path);
        return c;
      }
      if ((m = /^clients\/(\d+)\/identifiers$/.exec(path))) return identifiers.get(+m[1]) ?? [];
      if ((m = /^clients\/(\d+)\/accounts$/.exec(path))) return { savingsAccounts: accounts.get(+m[1]) ?? [] };
      if (path.startsWith('clients?')) return { pageItems: [...clients.values()] };
      if ((m = /^datatables\/(\w+)\/(\d+)\?genericResultSet=true$/.exec(path))) return generic(m[1], +m[2]);
      throw new Error(`fake core: GET ${path}`);
    },
    async post(path, body) {
      calls.push(['POST', path, body]);
      let m;
      if ((m = /^datatables\/(\w+)\/(\d+)$/.exec(path))) {
        const key = `${m[1]}/${m[2]}`;
        if (rows.has(key)) throw new CoreError(403, { errors: [{ defaultUserMessage: 'duplicate' }] }, path);
        rows.set(key, { values: { ...body }, updatedAt: clock });
        return { resourceId: +m[2] };
      }
      if ((m = /^clients\/(\d+)\/notes$/.exec(path))) return notes.push([+m[1], body.note]);
      if ((m = /^savingsaccounts\/(\d+)\?command=(blockDebit|unblockDebit)$/.exec(path))) {
        for (const list of accounts.values()) {
          const a = list.find((x) => x.id === +m[1]);
          if (a) a.subStatus = { blockDebit: m[2] === 'blockDebit' };
        }
        return {};
      }
      throw new Error(`fake core: POST ${path}`);
    },
    async put(path, body) {
      calls.push(['PUT', path, body]);
      const m = /^datatables\/(\w+)\/(\d+)$/.exec(path);
      const key = `${m[1]}/${m[2]}`;
      if (!rows.has(key)) throw new CoreError(404, null, path);
      rows.set(key, { values: { ...rows.get(key).values, ...body }, updatedAt: clock });
      return {};
    },
    async delete(path) {
      calls.push(['DELETE', path]);
      const m = /^datatables\/(\w+)\/(\d+)$/.exec(path);
      if (!rows.delete(`${m[1]}/${m[2]}`)) throw new CoreError(404, null, path);
      return {};
    }
  };
  return {
    core,
    clients,
    identifiers,
    accounts,
    rows,
    notes,
    calls,
    tick: (ms) => (clock += ms),
    now: () => clock,
    addClient(id, { firstname, lastname, status = 300, dob = [1990, 1, 2], bvn, nin }) {
      clients.set(id, { id, firstname, lastname, dateOfBirth: dob, status: { id: status }, legalForm: { id: 1 } });
      identifiers.set(id, [bvn && { documentType: { name: 'BVN' }, documentKey: bvn, status: 'Active' }, nin && { documentType: { name: 'NIN' }, documentKey: nin, status: 'Active' }].filter(Boolean));
      accounts.set(id, [{ id: id * 10, status: { active: true }, subStatus: {} }]);
    },
    decide(id, values) {
      const key = `${DATATABLES.review.name}/${id}`;
      rows.set(key, { values: { ...(rows.get(key)?.values ?? {}), ...values }, updatedAt: clock });
    },
    row: (table, id) => rows.get(`${table}/${id}`)?.values ?? null
  };
}

function setup({ provider = createSimulator(), policy = {} } = {}) {
  const f = fakeCore();
  const store = openStore({ file: ':memory:', dataKey: DATA_KEY, now: f.now });
  const engine = createEngine({ core: f.core, provider, store, policy, log: () => {}, now: f.now });
  return { f, store, engine };
}

test('a customer with a verified BVN and no matches is cleared for activation', async () => {
  const { f, engine, store } = setup();
  f.addClient(2, { firstname: 'Adaeze', lastname: 'Okafor', status: 100, dob: [1991, 4, 17], bvn: '22212345601' });
  const state = await engine.review(2);
  assert.equal(state.result, RESULTS.clear);
  assert.equal(state.tier, 'Tier 1');
  assert.equal(state.gateOpen, true);
  assert.ok(f.row(DATATABLES.clearance.name, 2), 'clearance row written so Fineract allows activation');
  const view = f.row(DATATABLES.screening.name, 2);
  assert.equal(view.result, 'Clear');
  assert.equal(view.bvn_check, 'Verified');
  assert.equal(view.nin_check, 'Not provided');
  assert.equal(view.sanctions, 'No match');
  assert.equal(f.notes.length, 0, 'a clean first screening needs no note');
  assert.equal(store.verifyAudit().ok, true);
});

test('no BVN or NIN: waiting, not cleared, transfers only between own accounts', async () => {
  const { f, engine } = setup();
  f.addClient(3, { firstname: 'Kemi', lastname: 'Bello', status: 100 });
  const state = await engine.review(3);
  assert.equal(state.result, RESULTS.waiting);
  assert.equal(state.tier, 'Unverified');
  assert.equal(f.row(DATATABLES.clearance.name, 3), null);
  const own = await engine.assess({ clientId: 3, kind: 'own', amount: 1000 });
  assert.equal(own.decision, 'allow');
  const other = await engine.assess({ clientId: 3, kind: 'beneficiary', amount: 1000, toClientId: 3 });
  assert.equal(other.decision, 'block');
  assert.equal(other.code, 'KYC_REQUIRED');
});

test('a PEP match needs review; an officer decision made afterwards clears it, an old one does not', async () => {
  const { f, engine } = setup();
  f.addClient(4, { firstname: 'Ada', lastname: 'Peptest', status: 100, bvn: '22212345604' });
  f.decide(4, { screening_decision: DECISIONS.clear }); // left over from before this match came up
  f.tick(5000);
  let state = await engine.review(4);
  assert.equal(state.result, RESULTS.review);
  assert.equal(state.hold, false, 'a PEP match alone does not hold transfers');
  assert.equal(f.row(DATATABLES.clearance.name, 4), null, 'cannot be activated yet');
  assert.match(f.row(DATATABLES.screening.name, 4).match_details, /PEP: Ada Peptest - 100% name match/);
  assert.equal(f.notes.length, 1);

  f.tick(60_000);
  f.decide(4, { screening_decision: DECISIONS.edd, kyc_tier: 'Tier 2' });
  state = await engine.review(4);
  assert.equal(state.result, RESULTS.edd);
  assert.equal(state.tier, 'Tier 2');
  assert.ok(f.row(DATATABLES.clearance.name, 4));
  assert.equal(f.row(DATATABLES.screening.name, 4).risk_rating, 'High');

  // Screened again later with the same match: the decision still stands.
  f.tick(31 * 86_400_000);
  state = await engine.review(4);
  assert.equal(state.result, RESULTS.edd);
});

test('a sanctions match holds transfers; "restrict" blocks debits in Fineract and lifting it unblocks them', async () => {
  const { f, engine } = setup();
  f.addClient(5, { firstname: 'Bako', lastname: 'Sanctiontest', bvn: '22212345605' });
  let state = await engine.review(5);
  assert.equal(state.result, RESULTS.review);
  assert.equal(state.hold, true);
  const held = await engine.assess({ clientId: 5, kind: 'beneficiary', amount: 500, toClientId: 9 });
  assert.equal(held.decision, 'hold');
  assert.equal(held.code, 'UNDER_REVIEW');

  f.tick(1000);
  f.decide(5, { screening_decision: DECISIONS.restrict });
  state = await engine.review(5);
  assert.equal(state.result, RESULTS.restricted);
  assert.deepEqual(state.blocked, [50]);
  assert.equal(f.accounts.get(5)[0].subStatus.blockDebit, true);
  assert.equal((await engine.assess({ clientId: 5, kind: 'own', amount: 10 })).code, 'RESTRICTED');

  f.tick(1000);
  f.decide(5, { screening_decision: DECISIONS.clear });
  state = await engine.review(5);
  assert.equal(state.result, RESULTS.cleared);
  assert.deepEqual(state.blocked, []);
  assert.equal(f.accounts.get(5)[0].subStatus.blockDebit, false);
});

test('ID problems need review: not found, watch-listed, or someone else', async () => {
  const { f, engine } = setup();
  f.addClient(6, { firstname: 'Uche', lastname: 'Obi', bvn: SIMULATED_IDS.notFound });
  f.addClient(7, { firstname: 'Uche', lastname: 'Obi', bvn: SIMULATED_IDS.watchlisted });
  f.addClient(8, { firstname: 'Uche', lastname: 'Obi', nin: SIMULATED_IDS.someoneElse });
  assert.equal((await engine.review(6)).identity.bvn.outcome, 'Not found');
  assert.equal((await engine.review(7)).identity.bvn.outcome, 'Watchlisted');
  const s8 = await engine.review(8);
  assert.equal(s8.identity.nin.outcome, 'Name mismatch');
  assert.equal(s8.hold, true);
  assert.match(f.row(DATATABLES.screening.name, 8).match_details, /NIN record: Simulated Otherperson/);
});

test('a provider outage is retried later and never clears anyone', async () => {
  let fail = true;
  const sim = createSimulator();
  const provider = { ...sim, async screen(p) { if (fail) throw new ProviderError('down', { retryable: true }); return sim.screen(p); } };
  const { f, engine } = setup({ provider });
  f.addClient(10, { firstname: 'Tola', lastname: 'Ade', status: 100, bvn: '22212345610' });
  let state = await engine.review(10);
  assert.equal(state.result, RESULTS.failed);
  assert.equal(state.gateOpen, false);
  assert.equal((await engine.assess({ clientId: 10, kind: 'beneficiary', amount: 5, toClientId: 10 })).code, 'NOT_SCREENED');
  fail = false;
  state = await engine.review(10);
  assert.equal(state.result, RESULTS.failed, 'waits for the retry time');
  f.tick(16 * 60_000);
  state = await engine.review(10);
  assert.equal(state.result, RESULTS.clear);
});

test('tier limits, daily limits and reservations', async () => {
  const { f, engine } = setup();
  f.addClient(11, { firstname: 'Folake', lastname: 'Adeyemi', bvn: '22212345611' });
  f.addClient(12, { firstname: 'Ibrahim', lastname: 'Musa', bvn: '22212345612' });
  await engine.review(12);
  const over = await engine.assess({ clientId: 11, kind: 'beneficiary', amount: 60_000, toClientId: 12, toAccountId: 120 });
  assert.equal(over.code, 'OVER_TRANSFER_LIMIT');
  assert.match(over.message, /₦50,000/);

  const a = await engine.assess({ clientId: 11, kind: 'beneficiary', amount: 30_000, toClientId: 12, toAccountId: 120 });
  assert.equal(a.decision, 'allow');
  const b = await engine.assess({ clientId: 11, kind: 'beneficiary', amount: 30_000, toClientId: 12, toAccountId: 120 });
  assert.equal(b.code, 'OVER_DAILY_LIMIT', 'the first transfer is reserved even before it is confirmed');
  assert.match(b.message, /₦20,000 more today/);
  assert.equal(engine.release(a.assessmentId).ok, true);
  const c = await engine.assess({ clientId: 11, kind: 'beneficiary', amount: 30_000, toClientId: 12, toAccountId: 120 });
  assert.equal(c.decision, 'allow');
  assert.equal((await engine.confirm(c.assessmentId, { reference: 'R1' })).ok, true);
  assert.equal((await engine.confirm(c.assessmentId, { reference: 'R1' })).ok, false, 'confirming twice does nothing');
  assert.equal((await engine.standing(11)).remainingToday, 20_000);

  f.tick(24 * 3_600_000);
  assert.equal((await engine.standing(11)).remainingToday, 50_000, 'limits reset each day (Lagos time)');
});

test('new beneficiaries, restricted payees, velocity and reporting flags', async () => {
  const { f, engine } = setup({ policy: { velocity: { count: 2, minutes: 60 }, reportingThreshold: 1_000_000 } });
  f.addClient(13, { firstname: 'Adaeze', lastname: 'Okafor', bvn: '22212345613' });
  f.addClient(14, { firstname: 'Ibrahim', lastname: 'Musa', bvn: '22212345614' });
  f.addClient(15, { firstname: 'Bako', lastname: 'Sanctiontest', bvn: '22212345615' });
  f.decide(13, { kyc_tier: 'Tier 3' });
  await engine.review(13);

  const fresh = await engine.assess({ clientId: 13, kind: 'beneficiary', amount: 60_000, toClientId: 14, toAccountId: 140, beneficiaryAddedAt: f.now() - 3_600_000 });
  assert.equal(fresh.code, 'NEW_BENEFICIARY_LIMIT');
  const old = await engine.assess({ clientId: 13, kind: 'beneficiary', amount: 60_000, toClientId: 14, toAccountId: 140, beneficiaryAddedAt: f.now() - 48 * 3_600_000 });
  assert.equal(old.decision, 'allow');

  const toSanctioned = await engine.assess({ clientId: 13, kind: 'beneficiary', amount: 100, toClientId: 15, toAccountId: 150 });
  assert.equal(toSanctioned.code, 'PAYEE_UNDER_REVIEW');

  const large = { clientId: 13, kind: 'beneficiary', amount: 950_000, toClientId: 14, toAccountId: 140 };
  assert.equal((await engine.assess(large)).code, 'LIVENESS_REQUIRED');
  const selfie = await engine.checkLiveness({ clientId: 13, image: 'aGVsbG8=', amount: 950_000 });
  assert.equal(selfie.passed, true);
  const big = await engine.assess({ ...large, livenessId: selfie.livenessId });
  assert.deepEqual(big.flags, ['DAILY_TOTAL_OVER_THRESHOLD', 'LIVENESS_CHECKED']);
  await engine.confirm(big.assessmentId, { reference: 'BIG1' });
  assert.match(f.notes.at(-1)[1], /₦950,000 \(reference BIG1\).*past ₦1,000,000.*NFIU/);

  const fourth = await engine.assess({ clientId: 13, kind: 'beneficiary', amount: 10, toClientId: 14, toAccountId: 140 });
  assert.equal(fourth.code, 'TOO_MANY_TRANSFERS');
});

test('the audit log detects edits, deletions and a wrong key', async () => {
  const { mkdtempSync, rmSync } = await import('node:fs');
  const { tmpdir } = await import('node:os');
  const { join } = await import('node:path');
  const { DatabaseSync } = await import('node:sqlite');
  const dir = mkdtempSync(join(tmpdir(), 'xmylo-audit-'));
  try {
    const file = join(dir, 'c.db');
    const store = openStore({ file, dataKey: DATA_KEY });
    for (const n of [1, 2, 3]) store.audit('screened', { clientId: n, detail: { n } });
    assert.deepEqual(store.verifyAudit(), { ok: true, entries: 3 });
    const raw = new DatabaseSync(file);
    raw.exec(`UPDATE events SET detail = '{"n":99}' WHERE seq = 2`);
    assert.deepEqual(store.verifyAudit(), { ok: false, entries: 2, brokenAt: 2 });
    raw.exec(`UPDATE events SET detail = '{"n":2}' WHERE seq = 2`);
    assert.equal(store.verifyAudit().ok, true);
    raw.exec('DELETE FROM events WHERE seq = 2');
    assert.equal(store.verifyAudit().brokenAt, 3);
    raw.close();
    store.close();
    const other = openStore({ file, dataKey: 'x'.repeat(40) });
    assert.equal(other.verifyAudit().brokenAt, 1, 'entries made with another key do not check out');
    other.close();
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('identity lookup: BVN and NIN of the same person fill in the form', async () => {
  const { engine, store } = setup();
  const r = await engine.lookup({ bvn: '22233344401', nin: '70033344401', actor: 'test' });
  assert.equal(r.ok, true);
  assert.equal(r.match, 'match');
  assert.deepEqual(r.verified, ['bvn', 'nin']);
  assert.equal(r.person.firstName, 'Chinedu');
  assert.equal(r.person.middleName, 'Emeka');
  assert.equal(r.person.lastName, 'Obi');
  assert.equal(r.person.dateOfBirth, '1990-03-21');
  assert.equal(r.person.gender, 'Male');
  assert.equal(r.person.phone, '08031110401');
  const audit = store.recentEvents(null, 5).find((e) => e.type === 'identity_lookup');
  assert.ok(audit, 'lookups are audited');
  assert.doesNotMatch(JSON.stringify(audit), /22233344401|70033344401/, 'the audit log never holds the full numbers');
});

test('identity lookup: different people, unknown numbers, a child', async () => {
  const { engine } = setup();
  const mismatch = await engine.lookup({ bvn: '22299900001', nin: '70099900002' });
  assert.equal(mismatch.ok, false);
  assert.equal(mismatch.match, 'mismatch');
  assert.equal(mismatch.person, null, 'nothing is filled in when the IDs disagree');
  assert.match(mismatch.problems[0].message, /different people/);

  const missing = await engine.lookup({ bvn: '00000000000' });
  assert.equal(missing.ok, false);
  assert.equal(missing.problems[0].field, 'bvn');

  const bad = await engine.lookup({ nin: '1234' });
  assert.equal(bad.ok, false);
  assert.match(bad.problems[0].message, /11 digits/);

  const child = await engine.lookup({ nin: '70033344409' });
  assert.equal(child.ok, true);
  assert.equal(child.match, 'single');
  assert.ok(child.person.age < 18);
});

test('identity lookup: answers are reused instead of paying for the same lookup twice', async () => {
  let calls = 0;
  const sim = createSimulator();
  const provider = { ...sim, verifyBvn: async (...a) => (calls++, sim.verifyBvn(...a)) };
  const { engine } = setup({ provider });
  await engine.lookup({ bvn: '22233344402' });
  await engine.lookup({ bvn: '22233344402' });
  assert.equal(calls, 1);
});

test('tiers: BVN or NIN gives Tier 1; both plus an ID document and address give Tier 2; an officer gives Tier 3', async () => {
  const { f, engine } = setup();
  f.addClient(20, { firstname: 'Aisha', lastname: 'Bello', dob: [1994, 12, 5], bvn: '22233344402' });
  assert.equal((await engine.review(20, { force: true })).tier, 'Tier 1');
  f.identifiers.get(20).push({ documentType: { name: 'NIN' }, documentKey: '70033344402', status: 'Active' });
  assert.equal((await engine.review(20, { force: true })).tier, 'Tier 1', 'BVN and NIN alone are not enough');
  f.rows.set(`${DATATABLES.kyc.name}/20`, { values: { residential_address: '12 Herbert Macaulay Way, Yaba', id_document_type: 'International passport', id_document_number: 'A01234567' }, updatedAt: f.now() });
  assert.equal((await engine.review(20, { force: true })).tier, 'Tier 2');
  f.decide(20, { [`XmyloKycTier_cd_kyc_tier`]: null, kyc_tier: 'Tier 3' });
  assert.equal((await engine.review(20, { force: true })).tier, 'Tier 3');
  const standing = await engine.standing(20);
  assert.equal(standing.maxBalance, null);
});
