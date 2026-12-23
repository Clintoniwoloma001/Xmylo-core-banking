import { test } from 'node:test';
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { openStore } from './store.mjs';
import { createOnboarding } from './onboarding.mjs';
import { createMandates } from './mandates.mjs';
import { createPayments } from './payments.mjs';
import { createRouter } from './payments/router.mjs';
import { createSimulatorRail } from './payments/rails.mjs';
import { createBillsRouter } from './payments/bills-router.mjs';
import { createBillSimulator } from './payments/bills.mjs';
import { fakeCore, fakeCompliance, fakeKeycloak, fakeNotifier, fakeLedger } from './test/fakes.mjs';

const CHINEDU = { firstName: 'Chinedu', middleName: 'Emeka', lastName: 'Obi', dateOfBirth: '1990-03-21', gender: 'Male', phone: '08031110401', age: 36 };
const AMARA = { firstName: 'Amara', middleName: 'Ifeoma', lastName: 'Obi', dateOfBirth: '2015-09-12', gender: 'Female', phone: null, age: 11 };
const people = { '22233344401': CHINEDU, '70033344401': CHINEDU, '70033344409': AMARA, '22299900001': { ...CHINEDU, firstName: 'Musa', lastName: 'Garba' }, '70099900002': { ...CHINEDU, firstName: 'Grace' } };
const SETTINGS = { bankName: 'Xmylo MFB', publicUrl: 'https://localhost:4201', officeExternalId: 'XMY-HO', products: { adult: 'Xmylo Everyday Savings', minor: 'Xmylo Kids Savings', current: 'Xmylo Current Account' }, ownBankCode: '090999' };
const PASSWORD = 'Plantain-Rice-42';

function setup() {
  const core = fakeCore();
  const compliance = fakeCompliance({ people });
  // compliance writes the clearance row Fineract checks on activation
  const review = compliance.review;
  compliance.review = async (id) => {
    const r = await review(id);
    if (r.gateOpen) core.state.tables.set(`xmylo_compliance_clearance/${id}`, { cleared: true });
    return r;
  };
  const keycloak = fakeKeycloak();
  const notify = fakeNotifier();
  const store = openStore({ file: ':memory:', dataKey: 'k'.repeat(40) });
  const onboarding = createOnboarding({ core, compliance, keycloak, notify, store, settings: SETTINGS });
  const ledger = fakeLedger([]);
  const payments = createPayments({ ledger, compliance, router: createRouter({ rails: [createSimulatorRail()] }), bills: createBillsRouter({ providers: [createBillSimulator()] }), store, ownBank: { code: '090999', name: 'Xmylo MFB' } });
  const mandates = createMandates({ core, ledger, payments, compliance, notify, store, onboarding, settings: SETTINGS });
  return { core, compliance, keycloak, notify, store, onboarding, mandates };
}

async function openAccount(o, n, extra = {}) {
  const started = await o.onboarding.start({ bvn: '22233344401', nin: '70033344401', ip: '10.0.0.1', ...extra });
  assert.equal(started.ok, true, JSON.stringify(started));
  await o.onboarding.verify({ applicationId: started.applicationId, code: n.lastCode() });
  return o.onboarding.complete({ applicationId: started.applicationId, email: 'chinedu@example.test', username: 'chinedu.obi', password: PASSWORD, consent: true, address: { line: '12 Allen Avenue, Ikeja', city: 'Ikeja', state: 'Lagos' } });
}

test('BVN and NIN first: checked together, code to the phone on record, then the form fills itself', async () => {
  const o = setup();
  const started = await o.onboarding.start({ bvn: '222 3334 4401', nin: '70033344401', ip: '10.0.0.1' });
  assert.equal(started.ok, true);
  assert.equal(started.sentTo, '0803•••0401');
  assert.equal('person' in started, false, 'nothing about the person before the code');
  assert.equal(o.notify.sent[0].to, '08031110401');
  await assert.rejects(o.onboarding.verify({ applicationId: started.applicationId, code: '000000' }), (e) => e.code === 'CODE_WRONG' && /4 tries/.test(e.message));
  const v = await o.onboarding.verify({ applicationId: started.applicationId, code: o.notify.lastCode() });
  assert.deepEqual([v.person.firstName, v.person.middleName, v.person.lastName, v.person.dateOfBirth, v.person.gender], ['Chinedu', 'Emeka', 'Obi', '1990-03-21', 'Male']);
  assert.deepEqual(v.verified, ['bvn', 'nin']);
  assert.equal(v.tier, 'Tier 1');
});

test("a BVN and NIN of different people, unknown numbers and children can't open accounts", async () => {
  const o = setup();
  const mismatch = await o.onboarding.start({ bvn: '22299900001', nin: '70099900002', ip: 'a' });
  assert.equal(mismatch.ok, false);
  assert.match(mismatch.problems[0].message, /same person/);
  const unknown = await o.onboarding.start({ bvn: '22200000000', ip: 'a' });
  assert.equal(unknown.ok, false);
  const child = await o.onboarding.start({ nin: '70033344409', ip: 'a' });
  assert.match(child.problems[0].message, /18 or older/);
  await assert.rejects(o.onboarding.start({ bvn: '123', ip: 'a' }), (e) => e.field === 'bvn');
  await assert.rejects(o.onboarding.start({ ip: 'a' }), (e) => e.field === 'bvn');
});

test('completing creates the sign-in, the customer with BVN and NIN, an active account and a self-service user', async () => {
  const o = setup();
  const done = await openAccount(o, o.notify);
  assert.equal(done.status, 'open');
  assert.match(done.accountNo, /^\d{9}$/);
  const [client] = o.core.state.clients.values();
  assert.equal(client.active, true);
  assert.equal(client.firstname, 'Chinedu');
  assert.deepEqual(client.dateOfBirth, [1990, 3, 21]);
  assert.equal(client.genderId, 22);
  assert.deepEqual(o.core.state.identifiers.map((i) => i.type), ['BVN', 'NIN']);
  assert.equal(o.core.state.tables.get(`xmylo_kyc_profile/${client.id}`).residential_address, '12 Allen Avenue, Ikeja');
  const [user] = o.keycloak.users.values();
  assert.equal(user.enabled, true);
  assert.deepEqual(user.requiredActions, ['CONFIGURE_TOTP']);
  assert.deepEqual(user.roles, ['customer']);
  assert.equal(o.core.state.users[0].username, user.id, 'Fineract self-service user is the Keycloak subject');
  assert.equal(o.core.state.users[0].isSelfServiceUser, true);
  assert.match(o.notify.sent.at(-1).text, new RegExp(done.accountNo));

  const again = await o.onboarding.start({ bvn: '22233344401', ip: '10.0.0.2' });
  assert.equal(again.existing, true, 'an existing customer is sent to sign in');
});

test('weak passwords and missing consent are refused before anything is created', async () => {
  const o = setup();
  const s = await o.onboarding.start({ bvn: '22233344401', ip: 'b' });
  await o.onboarding.verify({ applicationId: s.applicationId, code: o.notify.lastCode() });
  const base = { applicationId: s.applicationId, email: 'c@example.test', username: 'chinedu', password: PASSWORD, consent: true };
  await assert.rejects(o.onboarding.complete({ ...base, password: 'short' }), (e) => e.field === 'password');
  await assert.rejects(o.onboarding.complete({ ...base, password: 'Chinedu-is-great-1' }), (e) => e.field === 'password');
  await assert.rejects(o.onboarding.complete({ ...base, consent: false }), (e) => e.field === 'consent');
  await assert.rejects(o.onboarding.complete({ ...base, username: 'X' }), (e) => e.field === 'username');
  assert.equal(o.keycloak.users.size, 0);
  assert.equal(o.core.state.clients.size, 0);
});

test('KYC upgrade: an ID document and address move a customer with BVN and NIN to Tier 2', async () => {
  const o = setup();
  await openAccount(o, o.notify);
  const clientId = [...o.core.state.clients.keys()][0];
  o.core.state.tables.delete(`xmylo_kyc_profile/${clientId}`);
  let tier = 'Tier 1';
  o.compliance.standing = async () => ({ tier, status: 'active', perTransfer: 50_000, daily: 50_000, maxBalance: 300_000, usedToday: 0 });
  o.compliance.review = async () => {
    const row = o.core.state.tables.get(`xmylo_kyc_profile/${clientId}`);
    if (row?.id_document_number && row?.residential_address) tier = 'Tier 2';
    return { tier, gateOpen: true };
  };
  const before = await o.onboarding.kyc(clientId);
  assert.deepEqual(before.needs, ['id_document', 'address']);
  const file = { type: 'image/jpeg', data: Buffer.from('fake image').toString('base64') };
  const after = await o.onboarding.submitKyc(clientId, { idDocument: { type: 'International passport', number: 'a12345678', expiry: '2030-01-01', file }, address: { line: '12 Allen Avenue, Ikeja', city: 'Ikeja', state: 'Lagos' } }, 'chinedu');
  assert.equal(after.upgraded, true);
  assert.equal(after.tier, 'Tier 2');
  assert.equal(o.core.state.documents.length, 1);
  assert.equal(o.core.state.tables.get(`xmylo_kyc_profile/${clientId}`).id_document_number, 'A12345678');
  await assert.rejects(o.onboarding.submitKyc(clientId, { idDocument: { type: 'International passport', number: 'A1234567', expiry: '2020-01-01', file } }), (e) => e.field === 'idDocumentExpiry');
  await assert.rejects(o.onboarding.submitKyc(clientId, { idDocument: { type: 'International passport', number: 'A1234567', file: { type: 'text/html', data: 'PGI+' } } }), (e) => e.field === 'file');
});

test("someone else's NIN can't be added to an account", async () => {
  const o = setup();
  people['70011122233'] = { ...CHINEDU, firstName: 'Bola', lastName: 'Tinubu-Smith', dateOfBirth: '1970-01-01' };
  const s = await o.onboarding.start({ bvn: '22233344401', ip: 'c' });
  await o.onboarding.verify({ applicationId: s.applicationId, code: o.notify.lastCode() });
  await o.onboarding.complete({ applicationId: s.applicationId, email: 'c@example.test', username: 'chinedu', password: PASSWORD, consent: true });
  const clientId = [...o.core.state.clients.keys()][0];
  await assert.rejects(o.onboarding.submitKyc(clientId, { nin: '70011122233' }, 'chinedu'), (e) => e.code === 'ID_MISMATCH');
  const ok = await o.onboarding.submitKyc(clientId, { nin: '70033344401' }, 'chinedu');
  assert.deepEqual(ok.added, ['NIN']);
});

test("a parent opens a child's account from the child's NIN; the parent operates it", async () => {
  const o = setup();
  await openAccount(o, o.notify);
  const parentId = [...o.core.state.clients.keys()][0];
  o.core.state.clients.get(parentId).emailAddress = 'chinedu@example.test';
  const preview = await o.onboarding.minorLookup({ guardianId: parentId, nin: '70033344409' });
  assert.equal(preview.person.firstName, 'Amara');
  await assert.rejects(o.onboarding.minorLookup({ guardianId: parentId, nin: '70033344401' }), (e) => e.code === 'NOT_A_MINOR');
  const opened = await o.onboarding.openMinor({ guardianId: parentId, nin: '70033344409', relationship: 'Father', consent: true }, o.mandates);
  assert.equal(opened.status, 'open');
  const child = [...o.core.state.clients.values()].find((c) => c.firstname === 'Amara');
  assert.equal(child.active, true);
  assert.equal(o.core.state.tables.get(`xmylo_guardian/${child.id}`).guardian_client_id, parentId);
  assert.equal(o.core.state.tables.get(`xmylo_guardian/${child.id}`).majority_on, '2033-09-12');
  const managed = await o.store.mandatesFor(parentId);
  assert.equal(managed.length, 1);
  assert.equal(managed[0].kind, 'minor');
  assert.equal(managed[0].myRole, 'guardian');
});

test('an application held for review opens once compliance clears it', async () => {
  const o = setup();
  o.core.post = ((post) => async (path, body) => {
    const r = await post(path, body);
    if (path === 'clients') {
      // the fake compliance holds client IDs starting with 9
      const id = r.clientId;
      const held = 900 + id;
      o.core.state.clients.set(held, { ...o.core.state.clients.get(id), id: held });
      o.core.state.clients.delete(id);
      return { clientId: held, resourceId: held };
    }
    return r;
  })(o.core.post);
  const result = await openAccount(o, o.notify);
  assert.equal(result.status, 'review');
  const [user] = o.keycloak.users.values();
  assert.equal(user.enabled, false);
  assert.equal(await o.onboarding.resumeWaiting(o.mandates), 0);
  const [clientId] = o.core.state.clients.keys();
  o.core.state.tables.set(`xmylo_compliance_clearance/${clientId}`, { cleared: true });
  o.store.applicationsWaiting(['review']); // still waiting until the finisher runs
  assert.equal(await o.onboarding.resumeWaiting(o.mandates), 1);
  assert.equal(user.enabled, true);
  assert.equal(o.core.state.clients.get(clientId).active, true);
});

test('the selfie is compulsory online, stands in for a lost phone, and a new number is confirmed', async () => {
  const o = setup();
  let result = { passed: false, code: 'NO_MATCH', message: 'No match.' };
  const asked = [];
  o.compliance.liveness = async (q) => (asked.push(q), result);
  const s = await o.onboarding.start({ bvn: '22233344401', ip: 'f' });
  const applicationId = s.applicationId;
  await assert.rejects(o.onboarding.face({ applicationId, image: 'x' }), (e) => e.code === 'FACE_NO_MATCH');
  result = { passed: true, livenessId: 'l1' };
  const v = await o.onboarding.face({ applicationId, image: 'x' });
  assert.equal(asked[1].bvn, '22233344401');
  assert.deepEqual([v.person.firstName, v.faceDone, v.phoneConfirmed], ['Chinedu', true, false]);
  const details = { applicationId, email: 'c@example.test', username: 'chinedu', password: PASSWORD, consent: true };
  await assert.rejects(o.onboarding.complete(details), (e) => e.code === 'PHONE_REQUIRED');
  await assert.rejects(o.onboarding.changePhone({ applicationId, phone: '12345' }), (e) => e.field === 'phone');
  await o.onboarding.changePhone({ applicationId, phone: '+234 809 000 0001' });
  assert.equal(o.notify.sent.at(-1).to, '08090000001');
  const changed = await o.onboarding.changePhone({ applicationId, code: o.notify.lastCode() });
  assert.equal(changed.person.phone, '08090000001');
  await o.onboarding.complete(details);
  assert.equal([...o.core.state.clients.values()][0].mobileNo, '08090000001');

  const b = setup();
  b.compliance.liveness = async () => ({ passed: true });
  const t = await b.onboarding.start({ bvn: '22233344401', ip: 'g' });
  await b.onboarding.verify({ applicationId: t.applicationId, code: b.notify.lastCode() });
  await assert.rejects(b.onboarding.complete({ ...details, applicationId: t.applicationId }), (e) => e.code === 'FACE_REQUIRED');
});
