import { test } from 'node:test';
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { openStore } from './store.mjs';
import { createPayments } from './payments.mjs';
import { createRouter } from './payments/router.mjs';
import { createSimulatorRail } from './payments/rails.mjs';
import { createBillsRouter } from './payments/bills-router.mjs';
import { createBillSimulator } from './payments/bills.mjs';
import { fakeLedger, fakeCompliance } from './test/fakes.mjs';

const OWN = { code: '090999', name: 'Xmylo MFB' };

function setup({ rails, compliance = fakeCompliance(), balance = 100_000, start = Date.UTC(2026, 11, 22, 9) } = {}) {
  let t = start;
  const now = () => t;
  const store = openStore({ file: ':memory:', dataKey: 'x'.repeat(40), now });
  const ledger = fakeLedger([
    { id: 1, accountNo: '000000001', clientId: 11, clientName: 'Adaeze Okafor', balance },
    { id: 2, accountNo: '000000002', clientId: 12, clientName: 'Ibrahim Musa', balance: 0 }
  ]);
  const router = createRouter({ rails: rails ?? [createSimulatorRail()], now });
  const payments = createPayments({ ledger, compliance, router, bills: createBillsRouter({ providers: [createBillSimulator()] }), store, ownBank: OWN, now });
  return { payments, ledger, store, compliance, advance: (ms) => (t += ms), now };
}

const send = (p, over = {}) => p.transfer({ requestId: randomUUID(), clientId: 11, accountId: 1, bankCode: '058', accountNumber: '0123456781', amount: 10_000, narration: 'Rent', actor: 'ada', ...over });

test('a successful transfer debits the amount, collects the fee with VAT and confirms the limit use', async () => {
  const { payments, ledger, compliance } = setup();
  const r = await send(payments);
  assert.equal(r.status, 'successful');
  assert.match(r.reference, /^XMY2612220{5}1$/);
  assert.equal(r.fee, 26.88); // N25 + 7.5% VAT, rounded
  assert.equal(ledger.accounts.get(1).balance, 100_000 - 10_000 - 26.88);
  assert.equal(r.to.bank, 'Guaranty Trust Bank');
  assert.ok(r.to.name.length > 3);
  assert.ok(compliance.calls.some(([k]) => k === 'confirm'));
  assert.equal(compliance.calls.find(([k]) => k === 'assess')[1].kind, 'external');
});

test('the same request ID never sends twice', async () => {
  const { payments, ledger } = setup();
  const id = randomUUID();
  const a = await send(payments, { requestId: id });
  const b = await send(payments, { requestId: id });
  assert.equal(a.reference, b.reference);
  assert.equal(ledger.postings.filter((p) => p.type === 'debit').length, 1);
});

test('a refused transfer is reversed and the fee dropped', async () => {
  const { payments, ledger, compliance } = setup();
  const r = await send(payments, { accountNumber: '0123456789' });
  assert.equal(r.status, 'reversed');
  assert.match(r.message, /dormant/);
  assert.equal(ledger.accounts.get(1).balance, 100_000);
  assert.ok([...ledger.charges.values()].every((c) => c.state === 'dropped'));
  assert.ok(compliance.calls.some(([k]) => k === 'release'));
});

test('a pending transfer is queried later: settled, or reversed', async () => {
  const { payments, ledger, advance } = setup();
  const ok = await send(payments, { accountNumber: '0123456788' });
  const bad = await send(payments, { accountNumber: '0123456787' });
  assert.equal(ok.status, 'pending');
  assert.equal(bad.status, 'pending');
  assert.equal(await payments.checkDue(), 0); // not due yet
  advance(25_000);
  assert.equal(await payments.checkDue(), 2);
  assert.equal(payments.get(ok.reference).status, 'successful');
  assert.equal(payments.get(bad.reference).status, 'reversed');
  assert.equal(ledger.accounts.get(1).balance, 100_000 - 10_000 - 26.88);
});

test('not enough money, limits and unknown accounts are refused before anything moves', async () => {
  const { payments, ledger } = setup({ balance: 10_010 });
  await assert.rejects(send(payments), (e) => e.code === 'INSUFFICIENT_FUNDS' && /26\.88/.test(e.message));
  await assert.rejects(send(payments, { amount: 100, accountNumber: '0000000000' }), (e) => e.code === 'ACCOUNT_NOT_FOUND');
  await assert.rejects(send(payments, { clientId: 12 }), (e) => e.field === 'fromAccountId');
  await assert.rejects(send(payments, { bankCode: OWN.code }), (e) => e.field === 'bankCode');
  const limited = setup({ compliance: fakeCompliance({ decision: 'deny' }) });
  await assert.rejects(send(limited.payments), (e) => e.code === 'LIMIT');
  assert.equal(ledger.postings.length, 0);
});

test('a rail that cannot be reached hands over to the next; an unknown outcome does not', async () => {
  const down = { name: 'nip', label: 'NIBSS NIP', mode: 'live', banks: async () => { throw new Error('down'); }, nameEnquiry: async () => { throw new Error('down'); }, send: async () => ({ state: 'failed', retryElsewhere: true, message: 'connection refused' }), status: async () => ({ state: 'not_found' }) };
  const { payments } = setup({ rails: [down, createSimulatorRail()] });
  const r = await send(payments);
  assert.equal(r.status, 'successful');
  assert.equal(r.via, 'Simulator (no money moves)');

  const unsure = { ...down, send: async () => ({ state: 'pending', providerRef: null, message: 'timed out' }), nameEnquiry: async () => ({ found: true, accountName: 'A B' }) };
  const second = setup({ rails: [unsure, createSimulatorRail()] });
  const p = await send(second.payments);
  assert.equal(p.status, 'pending');
  assert.equal(p.via, 'NIBSS NIP');
});

test('a transfer with no record at the rail after half an hour waits for a person, not a guess', async () => {
  const lost = { name: 'flutterwave', label: 'Flutterwave', mode: 'live', banks: async () => [], nameEnquiry: async () => ({ found: true, accountName: 'A B' }), send: async () => ({ state: 'pending', providerRef: null }), status: async () => ({ state: 'not_found' }) };
  const { payments, advance, ledger } = setup({ rails: [lost] });
  const r = await send(payments);
  advance(31 * 60_000);
  await payments.checkDue();
  assert.equal(payments.get(r.reference).status, 'needs_review');
  assert.equal(ledger.accounts.get(1).balance, 100_000 - 10_000); // fee still due, nothing reversed
});

test('bills: validate, pay, token for prepaid meters, and declined payments come back', async () => {
  const { payments, ledger } = setup();
  const check = await payments.validateBill({ category: 'electricity', billerId: 'simulator~sim-ikedc-pre', customerId: '45012345671' });
  assert.ok(check.customerName);
  await assert.rejects(payments.validateBill({ category: 'electricity', billerId: 'simulator~sim-ikedc-pre', customerId: '45012345670' }), (e) => e.code === 'CUSTOMER_NOT_FOUND');
  const paid = await payments.payBill({ requestId: randomUUID(), clientId: 11, accountId: 1, category: 'electricity', billerId: 'simulator~sim-ikedc-pre', itemId: 'any', customerId: '45012345671', amount: 5000 });
  assert.equal(paid.status, 'successful');
  assert.match(paid.token, /^\d{4}(-\d{4}){4}$/);
  assert.equal(paid.fee, 0);
  const tv = await payments.payBill({ requestId: randomUUID(), clientId: 11, accountId: 1, category: 'tv', billerId: 'simulator~sim-gotv', itemId: 'max', customerId: '7012345671' });
  assert.equal(tv.amount, 8500); // the bouquet price, not what was typed
  const declined = await payments.payBill({ requestId: randomUUID(), clientId: 11, accountId: 1, category: 'airtime', billerId: 'simulator~sim-mtn-vtu', itemId: 'any', customerId: '08030000009', amount: 500 });
  assert.equal(declined.status, 'reversed');
  assert.equal(ledger.accounts.get(1).balance, 100_000 - 5000 - 8500);
});

test('incoming transfers are credited once per NIP session, within the tier balance limit', async () => {
  const { payments, ledger } = setup();
  const a = await payments.inward({ sessionId: '999058261222090000000000000001', accountNo: '000000002', amount: 20_000, senderName: 'Tola Ade', senderBank: 'GTBank' });
  const again = await payments.inward({ sessionId: '999058261222090000000000000001', accountNo: '000000002', amount: 20_000, senderName: 'Tola Ade', senderBank: 'GTBank' });
  assert.equal(a.code, '00');
  assert.equal(again.duplicate, true);
  assert.equal(ledger.accounts.get(2).balance, 20_000);
  const big = await payments.inward({ sessionId: '999058261222090000000000000002', accountNo: '000000002', amount: 290_000, senderName: 'Tola Ade', senderBank: 'GTBank' });
  assert.equal(big.code, '61'); // Tier 1: N300,000 maximum balance
  assert.equal(ledger.accounts.get(2).balance, 20_000);
});

test('the hub stopping between debit and send is put right on the next check', async () => {
  const { payments, store, ledger, advance } = setup();
  const p = store.createPayment({ id: 'XMY261222999999', kind: 'transfer', clientId: 11, accountId: 1, requestKey: 'k', amount: 500, fee: 10.75, status: 'created', detail: { accountNumber: '0123456781' } }).payment;
  const tx = await ledger.debit(1, { amount: 500, reference: p.id, note: '' });
  store.updatePayment(p.id, { status: 'debited', detail: { ...p.detail, debitId: tx }, nextCheckAt: Date.UTC(2026, 11, 22, 9, 2) });
  advance(3 * 60_000);
  await payments.checkDue();
  assert.equal(payments.get(p.id).status, 'reversed');
  assert.equal(ledger.accounts.get(1).balance, 100_000);
});
