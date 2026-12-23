import { test } from 'node:test';
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { openStore } from './store.mjs';
import { createOnboarding } from './onboarding.mjs';
import { createMandates, approvalsNeeded } from './mandates.mjs';
import { createPayments } from './payments.mjs';
import { createRouter } from './payments/router.mjs';
import { createSimulatorRail } from './payments/rails.mjs';
import { createBillsRouter } from './payments/bills-router.mjs';
import { createBillSimulator } from './payments/bills.mjs';
import { fakeCore, fakeCompliance, fakeKeycloak, fakeNotifier, fakeLedger } from './test/fakes.mjs';

const SETTINGS = { bankName: 'Xmylo MFB', publicUrl: 'https://localhost:4201', officeExternalId: 'XMY-HO', products: { adult: 'Xmylo Everyday Savings', minor: 'Xmylo Kids Savings', current: 'Xmylo Current Account' }, ownBankCode: '090999' };

/** Three active customers, each with an account, and a ledger that reads Fineract's fake savings accounts. */
async function setup() {
  const core = fakeCore();
  const compliance = fakeCompliance();
  const notify = fakeNotifier();
  const store = openStore({ file: ':memory:', dataKey: 'k'.repeat(40) });
  const ids = [];
  for (const [first, last] of [['Ada', 'Okafor'], ['Bayo', 'Adeyemi'], ['Chika', 'Eze']]) {
    const { clientId } = await core.post('clients', { firstname: first, lastname: last, officeId: 1, emailAddress: `${first.toLowerCase()}@example.test` });
    core.state.clients.get(clientId).active = true;
    const { savingsId } = await core.post('savingsaccounts', { clientId, productId: 1 });
    core.state.savings.get(savingsId).status = { active: true };
    ids.push({ clientId, accountId: savingsId, accountNo: core.state.savings.get(savingsId).accountNo });
  }
  const balances = new Map();
  const ledger = fakeLedger([]);
  // the ledger sees every savings account the fake core holds, with balances kept here
  ledger.account = async (id) => {
    const a = core.state.savings.get(Number(id));
    if (!ledger.accounts.has(a.id)) ledger.accounts.set(a.id, { ...a, balance: balances.get(a.id) ?? 0, active: true, officeId: 1 });
    const x = ledger.accounts.get(a.id);
    return { ...x, available: x.balance };
  };
  ledger.findAccount = async (no) => {
    const a = [...core.state.savings.values()].find((s) => s.accountNo === no);
    return a ? { id: a.id, accountNo: a.accountNo, clientId: a.clientId, clientName: a.clientName } : null;
  };
  const onboarding = createOnboarding({ core, compliance, keycloak: fakeKeycloak(), notify, store, settings: SETTINGS });
  const payments = createPayments({ ledger, compliance, router: createRouter({ rails: [createSimulatorRail()] }), bills: createBillsRouter({ providers: [createBillSimulator()] }), store, ownBank: { code: '090999', name: 'Xmylo MFB' } });
  const mandates = createMandates({ core, ledger, payments, compliance, notify, store, onboarding, settings: SETTINGS });
  const fund = async (accountId, amount) => {
    await ledger.account(accountId);
    ledger.accounts.get(accountId).balance = amount;
  };
  return { core, store, notify, ledger, mandates, ids, fund };
}

test('approval rules', () => {
  const s = [{ clientId: 1 }, { clientId: 2 }, { clientId: 3 }];
  assert.equal(approvalsNeeded({ type: 'any' }, [{ clientId: 1 }], s), 0);
  assert.equal(approvalsNeeded({ type: 'all' }, [{ clientId: 1 }], s), 2);
  assert.equal(approvalsNeeded({ type: 'count', count: 2 }, [{ clientId: 1 }, { clientId: 1 }], s), 1);
  assert.equal(approvalsNeeded({ type: 'count', count: 2 }, [{ clientId: 1 }, { clientId: 3 }], s), 0);
});

test('joint account "both to sign": invited, accepted, and a payment waits for the second signature', async () => {
  const { mandates, ids, notify, core, fund, ledger } = await setup();
  const [ada, bayo] = ids;
  await assert.rejects(mandates.inviteJoint({ clientId: ada.clientId, accountNo: bayo.accountNo, lastName: 'Wrong', rule: 'both' }), (e) => e.code === 'NO_MATCH');
  const inv = await mandates.inviteJoint({ clientId: ada.clientId, accountNo: bayo.accountNo, lastName: 'adeyemi', rule: 'both' });
  assert.match(notify.sent.at(-1).text, /invited you/);
  await assert.rejects(mandates.answerJoint({ clientId: ada.clientId, invitationId: inv.id, accept: true }), (e) => e.code === 'NOT_FOUND', 'only the invitee answers');
  const opened = await mandates.answerJoint({ clientId: bayo.clientId, invitationId: inv.id, accept: true });
  assert.equal(opened.status, 'accepted');
  assert.equal(opened.name, 'Ada Okafor & Bayo Adeyemi');

  const view = await mandates.managed(bayo.clientId);
  assert.equal(view.accounts.length, 1);
  assert.equal(view.accounts[0].rule, 'Both to sign');
  const jointId = view.accounts[0].accountId;
  assert.match(core.state.tables.get(`xmylo_account_mandate/${jointId}`).operating_rule, /Both to sign/);
  assert.deepEqual(mandates.restrictedOwnAccounts(ada.clientId), [jointId]);

  await fund(jointId, 50_000);
  const i = await mandates.instruct({ clientId: ada.clientId, accountId: jointId, requestId: randomUUID(), to: { bankCode: '058', accountNumber: '0123456781' }, amount: 5_000, narration: 'School fees', actor: 'ada' });
  assert.equal(i.status, 'pending');
  assert.equal(i.needed, 1);
  assert.equal(ledger.accounts.get(jointId).balance, 50_000, 'nothing moves on one signature');
  await assert.rejects(mandates.approve({ clientId: ada.clientId, instructionId: i.id }), (e) => e.code === 'ALREADY_APPROVED');
  await assert.rejects(mandates.approve({ clientId: ids[2].clientId, instructionId: i.id }), (e) => e.code === 'NOT_A_SIGNATORY');
  const done = await mandates.approve({ clientId: bayo.clientId, instructionId: i.id, actor: 'bayo' });
  assert.equal(done.status, 'executed');
  assert.equal(done.result.status, 'successful');
  assert.equal(ledger.accounts.get(jointId).balance, 50_000 - 5_000 - 10.75);
  await assert.rejects(mandates.approve({ clientId: bayo.clientId, instructionId: i.id }), (e) => e.code === 'NOT_PENDING');
});

test('a rejected instruction never pays; a payment within the bank goes account to account', async () => {
  const { mandates, ids, fund, ledger } = await setup();
  const [ada, bayo, chika] = ids;
  const inv = await mandates.inviteJoint({ clientId: ada.clientId, accountNo: bayo.accountNo, lastName: 'Adeyemi', rule: 'both' });
  await mandates.answerJoint({ clientId: bayo.clientId, invitationId: inv.id, accept: true });
  const jointId = (await mandates.managed(ada.clientId)).accounts[0].accountId;
  await fund(jointId, 20_000);
  await fund(chika.accountId, 0);
  const i = await mandates.instruct({ clientId: ada.clientId, accountId: jointId, requestId: randomUUID(), to: { bankCode: '090999', accountNumber: chika.accountNo }, amount: 3_000 });
  assert.equal(i.to.accountName, 'CHIKA EZE');
  const no = await mandates.reject({ clientId: bayo.clientId, instructionId: i.id });
  assert.equal(no.status, 'rejected');
  const j = await mandates.instruct({ clientId: bayo.clientId, accountId: jointId, requestId: randomUUID(), to: { bankCode: '090999', accountNumber: chika.accountNo }, amount: 3_000 });
  const paid = await mandates.approve({ clientId: ada.clientId, instructionId: j.id });
  assert.equal(paid.status, 'executed');
  assert.equal(ledger.accounts.get(jointId).balance, 17_000);
  assert.equal(ledger.accounts.get(chika.accountId).balance, 3_000);
});

test('corporate account: applied for online, opened when the bank activates the company, any 2 of 3 sign', async () => {
  const { mandates, ids, core, store } = await setup();
  const [ada, bayo, chika] = ids;
  await assert.rejects(mandates.applyCorporate({ clientId: ada.clientId, company: { name: 'Okafor Foods Ltd', rcNumber: 'xyz' }, signatories: [] }), (e) => e.field === 'rcNumber');
  const applied = await mandates.applyCorporate({
    clientId: ada.clientId, company: { name: 'Okafor Foods Ltd', rcNumber: 'RC 1234567' },
    signatories: [{ accountNo: bayo.accountNo, lastName: 'Adeyemi' }, { accountNo: chika.accountNo, lastName: 'Eze' }], rule: { type: 'count', count: 2 }
  });
  assert.equal(applied.status, 'review');
  const company = [...core.state.clients.values()].find((c) => c.legalFormId === 2);
  assert.equal(company.active, false);
  assert.equal(await mandates.resumeCorporate(), 0, 'nothing opens before the bank checks the CAC documents');
  company.active = true;
  assert.equal(await mandates.resumeCorporate(), 1);
  const view = await mandates.managed(chika.clientId);
  assert.equal(view.accounts[0].rule, 'Any 2 of 3 to sign');
  assert.equal(view.accounts[0].name, 'Okafor Foods Ltd');
  assert.equal(store.signatoriesOf(view.accounts[0].accountId).length, 3);
});
