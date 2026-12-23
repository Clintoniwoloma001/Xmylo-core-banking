import { test } from 'node:test';
import assert from 'node:assert/strict';
import { DEFAULT_CREDIT_POLICY, createOrigination, decide } from './origination.mjs';
import { createBureauSimulator, createBureaus, createCreditChek, createDojahBureau } from './credit-bureau.mjs';
import { createEasyPay } from './payments/rails.mjs';
import { parseCsv, reconcile } from './reconcile.mjs';
import { createStaffAccess, staffRequest } from './staff.mjs';
import { openStore } from './store.mjs';

const answer = (status, body) => new Response(JSON.stringify(body), { status, headers: { 'Content-Type': 'application/json' } });
const OK = { tier: 'Tier 3', status: 'ok' };
const clean = { provider: 'X', bureaus: ['CRC'], facilities: [], activeLoans: 1, delinquent: 0, overdue: 0, monthlyInstalments: 10_000, maxDaysInArrears: 0 };
const good = { report: clean, standing: OK, age: 35, principal: 200_000, months: 6, instalment: 38_000, monthlyIncome: 300_000, relationshipMonths: 14, averageBalance: 90_000 };
const codes = (r) => r.reasons.map((x) => x.code);

test('decisions: approve, refer and decline, each with reasons', () => {
  const a = decide(good);
  assert.equal(a.decision, 'approve');
  assert.equal(a.debtToIncome, 16);
  assert.equal(a.scorecard.reduce((n, p) => n + p.points, 0), a.score);
  assert.deepEqual([decide({ ...good, instalment: 200_000 }).decision, codes(decide({ ...good, instalment: 200_000 }))], ['decline', ['DTI']]);
  assert.deepEqual(codes(decide({ ...good, report: { ...clean, maxDaysInArrears: 120 } })), ['DEFAULT']);
  assert.deepEqual([decide({ ...good, report: { ...clean, overdue: 5_000 } }).decision, codes(decide({ ...good, report: { ...clean, overdue: 5_000 } }))], ['refer', ['OVERDUE']]);
  assert.deepEqual([decide({ ...good, report: null }).decision, codes(decide({ ...good, report: null }))], ['refer', ['NO_BUREAU']], 'no bureau answer is never an approval');
  assert.deepEqual(codes(decide({ ...good, monthlyIncome: 0 })), ['NO_INCOME']);
  assert.deepEqual(codes(decide({ ...good, standing: { tier: 'Unverified', status: 'ok' } })), ['ID']);
  assert.equal(decide({ ...good, standing: { tier: 'Tier 3', status: 'held' } }).decision, 'refer');
  assert.deepEqual(codes(decide({ ...good, age: 65 })), ['AGE']);
  const none = { report: { noHistory: true, facilities: [] } };
  assert.deepEqual(codes(decide({ ...good, ...none })), ['NO_HISTORY']);
  assert.equal(decide({ ...good, ...none, principal: 80_000, instalment: 15_000 }).decision, 'approve');
});

test('CreditChek and Dojah reports become one summary, using the worst figure', async () => {
  const score = {
    totalNoOfActiveLoans: [{ source: 'CRC', value: 1 }, { source: 'FIRST_CENTRAL', value: '3' }], totalOverdue: [{ source: 'CRC', value: '12,500.00' }, { source: 'CREDIT_REGISTRY', value: null }],
    maxNoOfDays: [{ source: 'CRC', value: 45 }], loanPerformance: [{ source: 'CRC', value: [{ loanProvider: 'A Bank', loanAmount: '10,000', outstandingBalance: 2000, performanceStatus: 'Performing' }] }]
  };
  let seen;
  const cc = createCreditChek({ secretKey: 'k', fetchImpl: async (url, o) => ((seen = [String(url), o.headers.token]), answer(200, { status: true, data: { name: 'A B', score, bureauStatus: { crc: 'success', firstCentral: 'error' } } })) });
  const r = await cc.report('22200000001');
  assert.deepEqual(seen, ['https://api.creditchek.africa/v1/credit/advanced?bvn=22200000001', 'k']);
  assert.deepEqual([r.activeLoans, r.overdue, r.maxDaysInArrears, r.bureaus, r.missing, r.facilities[0].amount], [3, 12_500, 45, ['CRC'], ['FirstCentral'], 10_000]);
  const empty = createCreditChek({ secretKey: 'k', fetchImpl: async () => answer(200, { status: false, message: 'No credit data available for this borrower', error: true, data: {} }) });
  assert.equal((await empty.report('22200000001')).noHistory, true);
  const broken = createCreditChek({ secretKey: 'k', fetchImpl: async () => answer(500, {}) });
  const dojah = createDojahBureau({ appId: 'a', secretKey: 's', fetchImpl: async () => answer(200, { entity: { score } }) });
  assert.equal((await createBureaus([broken, dojah]).report('22200000001')).provider, 'Dojah', 'the next provider answers when the first is down');
  await assert.rejects(createBureaus([broken]).report('22200000001'), /No credit bureau/);
});

function setup(bvn = '22200000001', loan = {}) {
  const store = openStore({ file: ':memory:', dataKey: 'k'.repeat(40) });
  const saved = [];
  const core = {
    get: async (p) => {
      if (p.endsWith('/identifiers')) return bvn ? [{ documentType: { name: 'BVN' }, documentKey: bvn }] : [];
      if (p.endsWith('/accounts')) return { savingsAccounts: [{ status: { active: true }, accountBalance: 90_000 }] };
      if (p.startsWith('loans/')) return { clientId: 5, principal: 200_000, termFrequency: 6, termPeriodFrequencyType: { value: 'Months' }, status: { pendingApproval: true }, repaymentSchedule: { periods: [{}, ...Array.from({ length: 6 }, (_, i) => ({ period: i + 1, totalDueForPeriod: 38_000 }))] }, ...loan };
      return { id: 5, dateOfBirth: [1990, 3, 1], activationDate: [2025, 1, 5] };
    },
    post: async (p, b) => saved.push([p, b]), put: async () => {}
  };
  const compliance = { standing: async () => OK, event: async () => ({}) };
  let pulls = 0;
  const sim = createBureauSimulator();
  const bureaus = createBureaus([{ ...sim, report: (b) => (pulls++, sim.report(b)) }]);
  const o = createOrigination({ core, compliance, bureaus, store, now: () => Date.parse('2026-06-01') });
  return { o, store, saved, pulls: () => pulls };
}

test('consent comes first; the report is reused; a decision fits one loan of that size', async () => {
  const { o, saved, pulls } = setup();
  const ask = { clientId: 5, principal: 200_000, months: 6, instalment: 38_000, monthlyIncome: 300_000, consent: true, actor: 'c' };
  await assert.rejects(o.assess({ ...ask, consent: false }), /agree/);
  assert.equal(pulls(), 0);
  const a = await o.assess(ask);
  assert.equal(a.decision, 'approve');
  await o.assess(ask);
  assert.equal(pulls(), 1);
  await assert.rejects(o.attach({ decisionId: a.id, loanId: 9, clientId: 6 }), /No such/);
  await o.attach({ decisionId: a.id, loanId: 9, clientId: 5 });
  assert.equal(saved[0][0], 'datatables/xmylo_credit_decision/9');
  await assert.rejects(o.attach({ decisionId: a.id, loanId: 10, clientId: 5 }), /already used/);
  const bigger = setup('22200000001', { principal: 900_000 });
  const small = await bigger.o.assess(ask);
  await assert.rejects(bigger.o.attach({ decisionId: small.id, loanId: 9, clientId: 5 }), /larger/);
});

test('officers override within their limit, with a reason, and never their own check', async () => {
  const { o } = setup('22200000009');
  const d = await o.assessLoan(9, { monthlyIncome: 300_000, consent: true, actor: 'ada' });
  assert.deepEqual([d.decision, codes(d)], ['decline', ['DEFAULT']]);
  const say = { decision: 'approve', reason: 'Lender letter shows it is settled', actor: 'bola', roles: ['Branch Manager'] };
  await assert.rejects(o.override(d.id, { ...say, actor: 'ada' }), (e) => e.code === 'MAKER_CHECKER');
  await assert.rejects(o.override(d.id, { ...say, roles: ['Loan Officer'] }), (e) => e.code === 'OVER_AUTHORITY');
  await assert.rejects(o.override(d.id, { ...say, reason: 'ok' }), /reason/);
  assert.equal((await o.override(d.id, say)).status, 'approve');
  const again = await o.assessLoan(9, { monthlyIncome: 300_000, consent: true, actor: 'ada' });
  assert.equal(again.decision, 'decline', 'a new check replaces the old one on the loan');
  assert.equal(o.list({ clientId: 5 }).length, 2);
  assert.ok(DEFAULT_CREDIT_POLICY.authority['Branch Manager'] >= 200_000);
});

test('EasyPay: one token, transfer and status query; no token means nothing was sent', async () => {
  const seen = [];
  const options = { baseUrl: 'https://apitest.example.test/', tokenUrl: 'https://apitest.example.test/token', clientId: 'c', clientSecret: 's', institutionCode: '090999', debitAccount: '0123456789', debitAccountName: 'XMYLO', now: () => new Date('2026-06-01T11:00:00Z') };
  const rail = createEasyPay({ ...options, fetchImpl: async (url, o) => {
    seen.push([new URL(url).pathname, o.body]);
    if (String(url).endsWith('/token')) return answer(200, { access_token: 'T', expires_in: 3600 });
    if (String(url).endsWith('nameenquiry')) return answer(200, { responseCode: '00', accountName: 'ADA OBI', sessionID: 'S1' });
    if (String(url).endsWith('fundstransfer')) return answer(200, { responseCode: '09' });
    return answer(200, { responseCode: '00' });
  } });
  assert.equal((await rail.nameEnquiry({ bankCode: '058', accountNumber: '0123456789' })).accountName, 'ADA OBI');
  const sent = await rail.send({ reference: 'XMY1', amount: 5000, bankCode: '058', accountNumber: '0123456789', accountName: 'ADA OBI', narration: 'x', sender: { name: 'B' } });
  assert.equal(sent.state, 'pending');
  assert.match(sent.providerRef, /^090999260601120000\d{12}$/);
  assert.equal((await rail.status({ providerRef: sent.providerRef })).state, 'successful');
  assert.equal(seen.filter(([p]) => p === '/token').length, 1);
  const noToken = createEasyPay({ ...options, fetchImpl: async () => answer(401, {}) });
  const r = await noToken.send({ reference: 'XMY2', amount: 1, bankCode: '058', accountNumber: '0123456789', accountName: 'A', narration: 'x' });
  assert.deepEqual([r.state, r.retryElsewhere], ['failed', true]);
});

test('reconciliation lists every difference', () => {
  const p = (id, amount, status, providerRef = null) => ({ id, amount, status, providerRef, provider: 'paystack' });
  const rows = parseCsv('\uFEFFReference,Amount,Status\r\nA,"1,000.00",success\r\nB,500,success\r\nR3,70,success\r\nD,10,failed\r\nZ,99,success\r\nA,1000,success');
  const r = reconcile([p('A', 1000, 'successful'), p('B', 450, 'successful'), p('C', 70, 'successful', 'R3'), p('D', 10, 'successful'), p('E', 20, 'successful'), p('F', 5, 'failed')], rows);
  assert.deepEqual(r.summary, { rows: 6, matched: 2, matchedAmount: 1070, differences: 5 });
  assert.deepEqual([r.amountDiffers[0].reference, r.statusDiffers[0].reference, r.notInFile[0].reference, r.notInBank[0].reference, r.duplicates[0].reference], ['B', 'D', 'E', 'Z', 'A']);
  assert.throws(() => reconcile([], parseCsv('x,y\n1,2')), /"reference" column/);
});

test('staff may do only what their Fineract role allows', async () => {
  let calls = 0;
  const accessFor = (permissions) => createStaffAccess({ fineract: {}, coreFor: () => ({ get: async (q) => (q === 'userdetails'
    ? (calls++, { userId: 1, roles: [{ id: 4, name: 'R' }, { id: 9, name: 'Old', disabled: true }], permissions: ['TWOFACTOR_AUTHENTICATED'] }) // what Fineract really answers to a Keycloak token
    : { permissionUsageData: q === 'roles/4/permissions' ? [...permissions.map((code) => ({ code, selected: true })), { code: 'ALL_FUNCTIONS', selected: false }] : [{ code: 'ALL_FUNCTIONS', selected: true }] }) }) });
  const teller = accessFor(['READ_xmylo_compliance_review']);
  const who = await teller('default', 'Bearer t');
  await teller('default', 'Bearer t');
  assert.equal(calls, 1, 'kept for a moment');
  const asked = [];
  const bank = { compliance: { staff: async (...a) => (asked.push(a), { ok: true }) } };
  const call = (access, method, path, body = {}) => staffRequest({ bank, method, path, query: new URLSearchParams(), body, who: 'ada', access });
  await call(who, 'GET', 'compliance/cases');
  await assert.rejects(call(who, 'POST', 'compliance/cases/1', { status: 'closed' }), (e) => e.status === 403);
  await assert.rejects(call(who, 'GET', 'compliance/audit'), (e) => e.status === 403);
  await assert.rejects(call(who, 'GET', 'compliance/../internal/customers'), (e) => e.status === 404);
  const officer = await accessFor(['UPDATE_xmylo_compliance_review'])('default', 'Bearer o');
  await call(officer, 'POST', 'compliance/cases/1', { status: 'closed', actor: 'someone else' });
  assert.equal(asked.at(-1)[2].actor, 'ada', 'who did it comes from the token, not the request');
  const auditor = await accessFor(['ALL_FUNCTIONS_READ'])('default', 'Bearer a');
  assert.equal(auditor.can('READ_AUDIT'), true);
  assert.equal(auditor.can('APPROVE_LOAN'), false);
});
