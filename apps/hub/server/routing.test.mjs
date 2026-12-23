// Routing and reversals: money leaves once or comes back, whatever the providers and the bank's own systems do.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { openStore } from './store.mjs';
import { createPayments } from './payments.mjs';
import { createRouter } from './payments/router.mjs';
import { createBillsRouter } from './payments/bills-router.mjs';
import { createBillSimulator } from './payments/bills.mjs';
import { fakeLedger, fakeCompliance } from './test/fakes.mjs';

const failed = (over = {}) => ({ state: 'failed', retryElsewhere: true, message: 'Float is empty', ...over });
const paid = { state: 'successful', message: 'Approved' };
const pending = (over = {}) => ({ state: 'pending', message: 'In progress', ...over });

/** A rail that gives its answers in turn (the last one repeats) and counts what it was asked. */
function rail(name, sends, statuses = [pending()]) {
  const next = (list, n) => { const a = list[Math.min(n, list.length - 1)]; return typeof a === 'function' ? a() : a; };
  const r = {
    name, label: name, mode: 'live', sent: 0, asked: 0,
    banks: async () => [], nameEnquiry: async () => ({ found: true, accountName: 'BOLA ADEWALE' }),
    send: async (p) => ({ providerRef: `${name}-${p.reference}`, ...(await next(sends, r.sent++)) }),
    status: async () => next(statuses, r.asked++),
    webhook: (raw) => JSON.parse(raw)
  };
  return r;
}
function setup(rails, { ledger: over = {}, bills = createBillsRouter({ providers: [createBillSimulator()] }) } = {}) {
  let t = Date.UTC(2026, 11, 22, 9);
  const now = () => t;
  const store = openStore({ file: ':memory:', dataKey: 'x'.repeat(40), now });
  const ledger = Object.assign(fakeLedger([{ id: 1, accountNo: '000000001', clientId: 11, clientName: 'Adaeze Okafor', balance: 100_000 }]), over);
  const compliance = fakeCompliance();
  const make = () => createPayments({ ledger, compliance, router: createRouter({ rails, now }), bills, store, ownBank: { code: '090999', name: 'Xmylo MFB' }, now });
  return { payments: make(), restart: make, ledger, store, compliance, balance: () => ledger.accounts.get(1).balance, advance: (ms) => (t += ms) };
}
const send = (p, over = {}) => p.transfer({ requestId: randomUUID(), clientId: 11, accountId: 1, bankCode: '058', accountNumber: '0123456781', amount: 10_000, actor: 'ada', ...over });

test('moves from provider to provider until one sends it, and debits the customer once', async () => {
  const rails = [rail('a', [failed()]), rail('b', [failed()]), rail('c', [paid]), rail('d', [paid])];
  const s = setup(rails);
  const r = await send(s.payments);
  assert.equal(r.status, 'successful');
  assert.equal(r.via, 'c');
  assert.deepEqual(rails.map((x) => x.sent), [1, 1, 1, 0]);
  assert.equal(s.ledger.postings.filter((p) => p.type === 'debit').length, 1);
  assert.equal('attempts' in r, false); // customers never see provider details
  assert.deepEqual(s.payments.staffView(s.store.payment(r.reference)).attempts.map((x) => x.state), ['failed', 'failed', 'successful']);
});

test('when no provider can send it, the money is back before the customer gets an answer', async () => {
  const s = setup([rail('a', [failed()]), rail('b', [failed()])]);
  const r = await send(s.payments);
  assert.equal(r.status, 'reversed');
  assert.equal(s.balance(), 100_000);
});

test('waiting for the switch: not sent elsewhere and not refunded, even after hours', async () => {
  const rails = [rail('a', [pending()]), rail('b', [paid])];
  const s = setup(rails);
  const r = await send(s.payments);
  for (let i = 0; i < 12; i++) {
    s.advance(30 * 60_000);
    await s.payments.checkDue();
  }
  assert.equal(s.payments.get(r.reference).status, 'pending');
  assert.equal(rails[1].sent, 0);
  assert.equal(s.balance(), 90_000);
});

test('a timeout is an unknown outcome: the next provider is not used', async () => {
  const rails = [rail('a', [() => { throw new Error('socket hang up'); }]), rail('b', [paid])];
  const s = setup(rails);
  assert.equal((await send(s.payments)).status, 'pending');
  assert.equal(rails[1].sent, 0);
});

test('accepted, then confirmed as not sent: the next provider pays it', async () => {
  const rails = [rail('a', [pending()], [{ state: 'failed', message: 'Switch declined' }]), rail('b', [paid])];
  const s = setup(rails);
  const r = await send(s.payments);
  s.advance(25_000);
  await s.payments.checkDue();
  assert.equal(s.payments.get(r.reference).status, 'successful');
  assert.deepEqual(rails.map((x) => x.sent), [1, 1]);
  assert.equal(s.ledger.postings.filter((p) => p.type === 'debit').length, 1);
});

test('confirmed as not sent much later: refunded, not sent out of the blue', async () => {
  const rails = [rail('a', [pending()], [{ state: 'failed', message: 'Switch declined' }]), rail('b', [paid])];
  const s = setup(rails);
  const r = await send(s.payments);
  s.advance(40 * 60_000);
  await s.payments.checkDue();
  assert.equal(s.payments.get(r.reference).status, 'reversed');
  assert.equal(rails[1].sent, 0);
  assert.equal(s.balance(), 100_000);
});

test('the hub stops in the middle of a send: after restart it asks that provider, and never refunds on a guess', async () => {
  let reached;
  const arrived = new Promise((r) => (reached = r));
  const a = rail('a', [() => (reached(), new Promise(() => {}))], [paid]);
  const b = rail('b', [paid]);
  const s = setup([a, b]);
  send(s.payments); // never finishes: the process "dies" here
  await arrived;
  const after = s.restart();
  s.advance(130_000);
  await after.checkDue();
  const [p] = after.history(11);
  assert.equal(p.status, 'successful');
  assert.equal(b.sent, 0);
  assert.ok(s.balance() < 90_000);
});

test('a webhook and the checker arriving together refund once', async () => {
  const s = setup([rail('a', [pending()], [{ state: 'failed', message: 'Declined' }])]);
  const r = await send(s.payments);
  s.advance(25_000);
  const hook = JSON.stringify({ reference: r.reference, state: 'failed' });
  await Promise.all([s.payments.checkDue(), s.payments.webhook('a', hook, {}), s.payments.webhook('a', hook, {})]);
  assert.equal(s.ledger.postings.filter((p) => p.type === 'reversal').length, 1);
  assert.equal(s.balance(), 100_000);
});

test('core banking is down when a refund is due: it is retried until the money is back', async () => {
  const s = setup([rail('a', [failed()])]);
  const { reverse } = s.ledger;
  s.ledger.reverse = async () => { throw new Error('Fineract is not answering'); };
  const r = await send(s.payments);
  assert.equal(r.status, 'pending');
  assert.match(r.statusText, /on its way back/);
  s.ledger.reverse = reverse;
  s.advance(31_000);
  await s.payments.checkDue();
  assert.equal(s.payments.get(r.reference).status, 'reversed');
  assert.equal(s.balance(), 100_000);
});

test("core banking takes the money but its answer is lost: nothing is sent and the money is found and returned", async () => {
  const a = rail('a', [paid]);
  const s = setup([a]);
  const { debit } = s.ledger;
  s.ledger.debit = async (...q) => { await debit(...q); throw new Error('timeout'); };
  const r = await send(s.payments);
  assert.equal(a.sent, 0);
  assert.equal(s.balance(), 90_000);
  s.advance(121_000);
  await s.payments.checkDue();
  assert.equal(s.payments.get(r.reference).status, 'reversed');
  assert.equal(s.balance(), 100_000);
});

test('a debit that lands late is still found and returned; the fee goes too', async () => {
  const s = setup([rail('a', [paid])]);
  const { debit } = s.ledger;
  s.ledger.debit = async () => { throw new Error('timeout'); };
  const r = await send(s.payments);
  s.advance(121_000);
  await s.payments.checkDue();
  assert.equal(s.payments.get(r.reference).status, 'pending'); // not written off yet
  await debit(1, { amount: 10_000, reference: r.reference });
  s.advance(121_000);
  await s.payments.checkDue();
  assert.equal(s.payments.get(r.reference).status, 'reversed');
  assert.equal(s.balance(), 100_000);
  assert.ok([...s.ledger.charges.values()].every((c) => c.state === 'dropped'));
});

test('a provider that claims success after a refund raises an alert instead of moving money', async () => {
  const s = setup([rail('a', [failed()])]);
  const r = await send(s.payments);
  await s.payments.webhook('a', JSON.stringify({ reference: r.reference, state: 'successful' }), {});
  assert.equal(s.store.payment(r.reference).status, 'needs_review');
  assert.equal(s.balance(), 100_000);
  await assert.rejects(s.payments.resolve(r.reference, { outcome: 'refund', reason: 'checked the statement', actor: 'ngozi' }), /manual entry/);
});

test('an unsettled payment is closed by two different people', async () => {
  const s = setup([rail('a', [pending()])]);
  const r = await send(s.payments);
  s.advance(25 * 3_600_000);
  await s.payments.checkDue();
  const decide = (actor, outcome = 'refund') => s.payments.resolve(r.reference, { outcome, reason: 'Statement shows no debit', actor });
  assert.equal((await decide('ngozi')).status, 'needs_review');
  assert.equal((await decide('ngozi')).status, 'needs_review');
  assert.equal((await decide('tunde')).status, 'reversed');
  assert.equal(s.balance(), 100_000);
});

test('bills: the same product is bought from the next provider, and a different one never is', async () => {
  const provider = (name, billers, items, pay) => ({ name, label: name, mode: 'live', categories: async () => [], billers: async () => billers, items: async (id) => items[id], validate: async () => ({ valid: true }), pay, status: async () => pending() });
  const bought = [];
  const first = provider('x', [{ id: '1', name: 'MTN VTU', category: 'airtime', customerLabel: 'Phone number' }], { 1: [{ id: 'any', name: 'Any', amount: null }] }, async () => failed());
  const second = provider('y', [{ id: '7', name: 'Glo airtime' }, { id: '9', name: 'MTN Nigeria airtime' }], { 7: [{ id: 'g', name: 'Any', amount: null }], 9: [{ id: 'm', name: 'Top up', amount: null }] }, async (p) => (bought.push([p.billerId, p.itemId, p.amount]), paid));
  const s = setup([rail('a', [paid])], { bills: createBillsRouter({ providers: [first, second] }) });
  const buy = (p) => p.payBill({ requestId: randomUUID(), clientId: 11, accountId: 1, category: 'airtime', billerId: 'x~1', itemId: 'any', customerId: '08031234567', amount: 1000, actor: 'ada' });
  assert.equal((await buy(s.payments)).status, 'successful');
  assert.deepEqual(bought, [['9', 'm', 1000]]);
  second.billers = async () => [{ id: '7', name: 'Glo airtime' }];
  assert.equal((await buy(s.payments)).status, 'reversed');
  assert.equal(bought.length, 1);
});
