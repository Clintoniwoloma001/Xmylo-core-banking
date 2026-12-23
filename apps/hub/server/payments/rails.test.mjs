import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createHash, createHmac } from 'node:crypto';
import { createNip, createPaystack, createFlutterwave, createKorapay, createInterswitch } from './rails.mjs';
import { createInterswitchBills } from './bills.mjs';
import { createRouter } from './router.mjs';

/** A fetch that answers from a table of [method, path-regex, status, body] and records every request. */
function fakeFetch(routes) {
  const calls = [];
  const fn = async (url, init = {}) => {
    const u = new URL(url);
    const body = init.body instanceof URLSearchParams ? Object.fromEntries(init.body) : init.body ? JSON.parse(init.body) : null;
    calls.push({ method: init.method ?? 'GET', path: u.pathname + u.search, headers: init.headers ?? {}, body });
    const route = routes.find(([m, re]) => m === (init.method ?? 'GET') && re.test(u.pathname + u.search));
    if (!route) throw Object.assign(new Error('fetch failed'), { cause: { code: 'ECONNREFUSED' } });
    const [, , status, answer] = route;
    if (status === 'timeout') throw Object.assign(new Error('timeout'), { name: 'TimeoutError' });
    return new Response(JSON.stringify(typeof answer === 'function' ? answer(body) : answer), { status });
  };
  fn.calls = calls;
  return fn;
}

const P = { reference: 'XMY261222000001', amount: 1500.5, bankCode: '058', accountNumber: '0123456789', accountName: 'Tola Adebayo', narration: 'Rent', nameEnquiryRef: 'NE1', sender: { name: 'Adaeze Chioma Okafor', accountNumber: '000000001' } };

test('Paystack: resolve, recipient once, transfer in kobo with our reference, verify, webhook signature', async () => {
  const f = fakeFetch([
    ['GET', /^\/bank\/resolve\?account_number=0123456789&bank_code=058$/, 200, { status: true, data: { account_name: 'TOLA ADEBAYO' } }],
    ['POST', /^\/transferrecipient$/, 201, { data: { recipient_code: 'RCP_1' } }],
    ['POST', /^\/transfer$/, 200, { message: 'Transfer has been queued', data: { status: 'pending', transfer_code: 'TRF_1' } }],
    ['GET', /^\/transfer\/verify\/xmy261222000001$/, 200, { data: { status: 'success' } }]
  ]);
  const ps = createPaystack({ secretKey: 'sk_test_abc', fetchImpl: f });
  assert.deepEqual(await ps.nameEnquiry({ bankCode: '058', accountNumber: '0123456789' }), { found: true, accountName: 'TOLA ADEBAYO' });
  const sent = await ps.send(P);
  assert.equal(sent.state, 'pending');
  await ps.send({ ...P, reference: 'XMY261222000002' });
  assert.equal(f.calls.filter((c) => c.path === '/transferrecipient').length, 1);
  const transfer = f.calls.find((c) => c.path === '/transfer');
  assert.deepEqual(transfer.body, { source: 'balance', amount: 150050, recipient: 'RCP_1', reference: 'xmy261222000001', reason: 'Rent', currency: 'NGN' });
  assert.equal(transfer.headers.Authorization, 'Bearer sk_test_abc');
  assert.equal((await ps.status({ providerRef: sent.providerRef })).state, 'successful');
  const raw = Buffer.from(JSON.stringify({ event: 'transfer.success', data: { reference: 'xmy261222000001' } }));
  assert.equal(ps.webhook(raw, { 'x-paystack-signature': 'nope' }), null);
  assert.deepEqual(ps.webhook(raw, { 'x-paystack-signature': createHmac('sha512', 'sk_test_abc').update(raw).digest('hex') }), { providerRef: 'xmy261222000001', state: 'successful' });
  assert.throws(() => createPaystack({ secretKey: 'pk_test_abc' }), /secret key/);
});

test('Flutterwave: transfer, status by ID, verif-hash webhook', async () => {
  const f = fakeFetch([
    ['POST', /^\/v3\/transfers$/, 200, { status: 'success', message: 'Transfer Queued Successfully', data: { id: 9001, status: 'NEW' } }],
    ['GET', /^\/v3\/transfers\/9001$/, 200, { data: { id: 9001, status: 'SUCCESSFUL', complete_message: 'Successful' } }]
  ]);
  const fw = createFlutterwave({ secretKey: 'FLWSECK_TEST-abc', secretHash: 'h4sh', fetchImpl: f });
  const sent = await fw.send(P);
  assert.deepEqual([sent.state, sent.providerRef], ['pending', '9001']);
  assert.deepEqual(f.calls[0].body, { account_bank: '058', account_number: '0123456789', amount: 1500.5, narration: 'Rent', currency: 'NGN', debit_currency: 'NGN', reference: 'XMY261222000001' });
  assert.equal((await fw.status({ providerRef: '9001' })).state, 'successful');
  const raw = Buffer.from(JSON.stringify({ event: 'transfer.completed', data: { id: 9001, reference: 'XMY261222000001', status: 'FAILED' } }));
  assert.equal(fw.webhook(raw, { 'verif-hash': 'wrong' }), null);
  assert.equal(fw.webhook(raw, { 'verif-hash': 'h4sh' }).state, 'failed');
});

test('Korapay: disburse shape, operations email (never the customer), signature over data', async () => {
  const f = fakeFetch([['POST', /disburse$/, 200, { status: true, data: { status: 'processing', reference: P.reference } }]]);
  const kp = createKorapay({ secretKey: 'sk_test_k', payoutEmail: 'payments@bank.example', fetchImpl: f });
  const sent = await kp.send(P);
  assert.equal(sent.state, 'pending');
  assert.deepEqual(f.calls[0].body.destination, { type: 'bank_account', amount: 1500.5, currency: 'NGN', narration: 'Rent', bank_account: { bank: '058', account: '0123456789' }, customer: { name: 'Tola Adebayo', email: 'payments@bank.example' } });
  const body = { event: 'transfer.success', data: { reference: P.reference, status: 'success' } };
  const sig = createHmac('sha256', 'sk_test_k').update(JSON.stringify(body.data)).digest('hex');
  assert.deepEqual(kp.webhook(Buffer.from(JSON.stringify(body)), { 'x-korapay-signature': sig }), { providerRef: P.reference, state: 'successful' });
});

test('Interswitch: Passport token once, name enquiry headers, MAC over the amounts', async () => {
  const f = fakeFetch([
    ['POST', /passport\/oauth\/token$/, 200, { access_token: 'tok', expires_in: 3600 }],
    ['GET', /DoAccountNameInquiry$/, 200, { AccountName: 'TOLA ADEBAYO', ResponseCode: '90000' }],
    ['POST', /TransferFunds$/, 200, { ResponseCode: '90000', ResponseCodeGrouping: 'SUCCESSFUL' }]
  ]);
  const isw = createInterswitch({ clientId: 'id', secret: 's', terminalId: '3PBL0001', fetchImpl: f });
  assert.equal((await isw.nameEnquiry({ bankCode: '058', accountNumber: '0123456789' })).accountName, 'TOLA ADEBAYO');
  const ne = f.calls.find((c) => /DoAccountNameInquiry/.test(c.path));
  assert.deepEqual([ne.headers.bankCode, ne.headers.accountId, ne.headers.TerminalId, ne.headers.Authorization], ['058', '0123456789', '3PBL0001', 'Bearer tok']);
  assert.equal((await isw.send(P)).state, 'successful');
  const t = f.calls.find((c) => /TransferFunds/.test(c.path)).body;
  assert.equal(t.mac, createHash('sha512').update('150050566CA150050566ACNG').digest('hex'));
  assert.deepEqual(t.beneficiary, { lastname: 'Adebayo', othernames: 'Tola' });
  assert.deepEqual(t.sender, { phone: '', email: '', lastname: 'Okafor', othernames: 'Adaeze Chioma' });
  assert.equal(f.calls.filter((c) => /token$/.test(c.path)).length, 1);
  assert.equal(f.calls[0].body.grant_type, 'client_credentials');
});

test('Interswitch bills: prepaid electricity token from RechargePIN', async () => {
  const f = fakeFetch([
    ['POST', /passport\/oauth\/token$/, 200, { access_token: 'tok', expires_in: 3600 }],
    ['POST', /\/Transactions$/, 200, { ResponseCode: '90000', ResponseCodeGrouping: 'SUCCESSFUL', RechargePIN: '1234 5678 9012 3456 7890', TransactionRef: 'ISW1' }]
  ]);
  const bills = createInterswitchBills({ clientId: 'id', secret: 's', terminalId: '3PBL0001', fetchImpl: f });
  const paid = await bills.pay({ reference: 'XMY261222000009', itemId: '0488051528', customerId: '45012345671', amount: 5000, phone: '08031110401' });
  assert.equal(paid.state, 'successful');
  assert.match(paid.token, /1234/);
  const req = f.calls.find((c) => /\/Transactions$/.test(c.path)).body;
  assert.equal(req.amount, '500000');
  assert.ok(req.requestReference.length <= 20);
});

test('NIP: 30-digit session IDs, name enquiry, approved, pending and refused codes', async () => {
  let code = '00';
  const f = fakeFetch([
    ['POST', /name-enquiry$/, 200, (b) => ({ ResponseCode: '00', AccountName: 'TOLA ADEBAYO', SessionID: b.SessionID, BankVerificationNumber: '22200000001', KYCLevel: '3' })],
    ['POST', /funds-transfer$/, 200, () => ({ ResponseCode: code })],
    ['POST', /tsq$/, 200, { ResponseCode: '00' }]
  ]);
  const nip = createNip({ url: 'https://nip-connector.bank.internal/', apiKey: 'k', institutionCode: '090999', fetchImpl: f, now: () => new Date(Date.UTC(2026, 11, 22, 9)) });
  const ne = await nip.nameEnquiry({ bankCode: '058', accountNumber: '0123456789' });
  assert.match(ne.ref, /^090999261222100000\d{12}$/);
  assert.equal(f.calls[0].body.DestinationInstitutionCode, '000013');
  assert.equal((await nip.send(P)).state, 'successful');
  assert.equal(f.calls[1].body.Amount, '1500.50');
  code = '09';
  assert.equal((await nip.send(P)).state, 'pending');
  code = '51';
  const refused = await nip.send(P);
  assert.deepEqual([refused.state, refused.retryElsewhere], ['failed', true]); // our settlement account: another rail may pay
  code = '07';
  assert.equal((await nip.send(P)).retryElsewhere, false); // invalid account: no rail could
  code = '94';
  assert.equal((await nip.send(P)).state, 'pending'); // duplicate: ask, never send again
  assert.equal((await nip.status({ providerRef: 'x' })).state, 'successful');
});

test('a timeout is an unknown outcome: never re-sent on another rail', async () => {
  const slow = createPaystack({ secretKey: 'sk_test_x', fetchImpl: fakeFetch([['POST', /transferrecipient$/, 200, { data: { recipient_code: 'R' } }], ['POST', /^\/transfer$/, 'timeout']]) });
  const backup = createKorapay({ secretKey: 'sk_test_k', payoutEmail: 'ops@bank.example', fetchImpl: fakeFetch([['POST', /disburse$/, 200, { data: { status: 'success' } }]]) });
  slow.banks = async () => [];
  const router = createRouter({ rails: [slow, backup] });
  const r = await router.send(P);
  assert.deepEqual([r.state, r.rail, r.attempts.length], ['pending', 'paystack', 1]);
  const down = createPaystack({ secretKey: 'sk_test_y', fetchImpl: fakeFetch([]) });
  down.banks = async () => [];
  const r2 = await createRouter({ rails: [down, backup] }).send(P);
  assert.deepEqual([r2.state, r2.rail, r2.attempts.length], ['successful', 'korapay', 2]);
});
