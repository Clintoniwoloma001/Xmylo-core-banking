// Opening accounts and moving customers up the CBN KYC tiers.
//
// Online account opening (internet banking, no sign-in yet):
//   1. start: the person types their BVN, NIN or both. They are looked up straight away (compliance service);
//      if both are given they must belong to the same person. A one-time code goes to the phone number on
//      the BVN / NIN record, which proves the ID is theirs. Nothing about the person is shown yet.
//   2. verify: with the right code, their name, date of birth, gender, phone and address come back to fill the
//      form. Name, date of birth and gender come from the ID record and cannot be changed. Phone and address can,
//      because people move and change numbers; a new number is confirmed with a code of its own.
//   3. face: a live selfie that matches the photo on the BVN or NIN (CBN circular PSP/DIR/PUB/CIR/001/001 makes
//      this compulsory for accounts opened online). Someone who no longer has the phone number on their ID can
//      do this step instead of the code, and then must give and confirm a new number.
//   4. complete: they add an email, username, password and (optionally) their address. The hub creates the
//      Keycloak sign-in, the Fineract customer with BVN / NIN as identifiers, and has them screened. If the
//      screening is clear the customer is activated, a savings account is opened and they can sign in at
//      once (Tier 1; Tier 2 with BVN, NIN, an ID document and an address). Otherwise a compliance officer
//      looks first, and the account opens when they clear it.
// KYC upgrades (signed in): add the missing BVN or NIN, an ID document and an address for Tier 2; proof of
// address for Tier 3, which a compliance officer confirms.
// Children's accounts (signed in): the parent or guardian gives the child's NIN; the child's details come
// from the NIN record; the account is the child's, operated by the guardian.
import { randomInt, randomBytes } from 'node:crypto';
import { CoreError } from '../../compliance/server/core.mjs';
import { DATATABLES as COMPLIANCE_TABLES, IDENTIFIER_TYPES } from '../../compliance/server/schema.mjs';
import { ClientError, invalid } from './errors.mjs';
import { HUB_TABLES, ID_DOCUMENTS } from './schema.mjs';
import { lagosToday } from './ledger.mjs';

const FMT = { locale: 'en', dateFormat: 'yyyy-MM-dd' };
const DT = { ...FMT, dateTimeFormat: 'yyyy-MM-dd HH:mm:ss' };
const EMAIL = /^[^\s@<>"',;:\\]+@[A-Za-z0-9.-]+\.[A-Za-z]{2,}$/;
const USERNAME = /^[a-z][a-z0-9._-]{3,29}$/;
const CODE_TTL_MS = 10 * 60_000;
const MAX_CODE_TRIES = 5;
const MAX_CODE_SENDS = 3;
const lagosNow = (t) => new Date(t + 3_600_000).toISOString().slice(0, 19).replace('T', ' ');
const maskPhone = (p) => (p ? `${p.slice(0, 4)}•••${p.slice(-4)}` : null);
const fullName = (p) => [p.firstName, p.middleName, p.lastName].filter(Boolean).join(' ');

/** A Fineract password nobody knows: Fineract wants one on every user, but sign-in happens in Keycloak. */
function unusedPassword() {
  for (;;) {
    const p = `Xm-${randomBytes(18).toString('base64url')}-9a`;
    if (!/(.)\1/.test(p)) return p;
  }
}

/**
 * @param {{ core: object, compliance: object, keycloak: object, notify: object, store: object, ledger: object,
 *           settings: { bankName: string, publicUrl: string, officeExternalId: string, products: { adult: string, minor: string, current: string } },
 *           log?: (l: string) => void, now?: () => number }} deps
 */
export function createOnboarding({ core, compliance, keycloak, notify, store, ledger, settings, log = () => {}, now = () => Date.now() }) {
  const perIp = new Map(); // ip -> [timestamps]
  let refs = null;

  /** Fineract IDs the hub needs, looked up by name once. */
  async function lookup() {
    if (refs) return refs;
    const [template, offices, products, codes, roles] = await Promise.all([core.get('clients/template'), core.get('offices'), core.get('savingsproducts'), core.get('codes'), core.get('roles')]);
    const office = offices.find((o) => o.externalId === settings.officeExternalId) ?? offices.find((o) => o.id === 1);
    const product = (name) => {
      const p = products.find((x) => x.name === name);
      if (!p) throw new Error(`Savings product "${name}" is missing. Run ./scripts/xmylo.sh seed.`);
      return p.id;
    };
    const idCode = codes.find((c) => c.name === 'Customer Identifier');
    const idTypes = Object.fromEntries((await core.get(`codes/${idCode.id}/codevalues`)).map((v) => [v.name, v.id]));
    const gender = Object.fromEntries((template.genderOptions ?? []).map((g) => [g.name.toLowerCase(), g.id]));
    const ss = roles.find((r) => r.name === 'Self Service User');
    refs = { officeId: office.id, products: { adult: product(settings.products.adult), minor: product(settings.products.minor), current: product(settings.products.current) }, idTypes, gender, selfServiceRole: ss?.id };
    return refs;
  }

  function limitIp(ip) {
    const t = now();
    const list = (perIp.get(ip) ?? []).filter((x) => t - x < 3_600_000);
    if (list.length >= 10) throw new ClientError(429, 'Too many attempts from this connection. Please try again in an hour.', { code: 'RATE_LIMITED' });
    list.push(t);
    perIp.set(ip, list);
    if (perIp.size > 10_000) perIp.delete(perIp.keys().next().value);
  }

  const cleanId = (v) => (v === undefined || v === null || v === '' ? null : String(v).replace(/\s+/g, ''));

  /** The Fineract customer who already has this BVN or NIN, or null. */
  async function existingCustomer(number) {
    if (!number) return null;
    const hits = await core.get(`search?query=${encodeURIComponent(number)}&resource=clientIdentifiers&exactMatch=true`).catch(() => []);
    const hit = (hits ?? []).find((h) => h.entityType === 'CLIENTIDENTIFIER' || h.entityType === 'CLIENT_IDENTIFIER');
    return hit ? { clientId: hit.parentId, name: hit.parentName } : null;
  }

  async function sendCode(app, phone) {
    if (app.codeSends >= MAX_CODE_SENDS) throw new ClientError(429, 'We have sent the code three times. Start again, or visit a branch.', { code: 'TOO_MANY_CODES' });
    const code = String(randomInt(0, 1_000_000)).padStart(6, '0');
    store.setCode(app.id, store.codeHash(app.id, code), CODE_TTL_MS);
    await notify.sms(phone, `${code} is your ${settings.bankName} account opening code. It expires in 10 minutes. Never share it with anyone, including bank staff.`);
  }

  // ------------------------------------------------------------ online account opening

  async function start({ bvn: rawBvn, nin: rawNin, ip }) {
    limitIp(ip ?? 'unknown');
    const bvn = cleanId(rawBvn);
    const nin = cleanId(rawNin);
    if (!bvn && !nin) throw invalid('Enter your BVN, your NIN or both.', 'bvn');
    for (const [v, f, label] of [[bvn, 'bvn', 'BVN'], [nin, 'nin', 'NIN']]) if (v && !/^\d{11}$/.test(v)) throw invalid(`Your ${label} has 11 digits.`, f);
    const idKey = store.fingerprint('applicant', bvn ?? '', nin ?? '');
    if (store.applicationsFor(idKey, now() - 86_400_000) >= 5) throw new ClientError(429, 'Too many attempts with these details today. Please visit a branch.', { code: 'RATE_LIMITED' });

    const check = await compliance.lookup({ bvn, nin, purpose: 'self_onboarding', actor: 'internet-banking' });
    if (!check.ok) return { ok: false, problems: check.problems, verified: check.verified };
    const person = check.person;
    if (person.age !== null && person.age < 18) {
      return { ok: false, problems: [{ field: nin ? 'nin' : 'bvn', message: 'You must be 18 or older to open an account yourself. A parent or guardian can open one for you in their internet banking.' }] };
    }
    if (!person.phone && !compliance.liveness) return { ok: false, problems: [{ field: 'bvn', message: 'There is no phone number on your ID record, so we cannot confirm it is you online. Please visit a branch.' }] };
    for (const number of [bvn, nin]) {
      const already = await existingCustomer(number);
      if (already) return { ok: false, existing: true, problems: [{ field: number === bvn ? 'bvn' : 'nin', message: `You already bank with ${settings.bankName}. Sign in to internet banking instead, or visit a branch if you can't.` }] };
    }
    const id = store.createApplication({ kind: 'account', status: 'code_sent', idKey, data: { bvn, nin, verified: check.verified, person, ip } });
    if (person.phone) await sendCode(store.application(id), person.phone);
    store.audit('application_started', { detail: { application: id, verified: check.verified } });
    return { ok: true, applicationId: id, sentTo: maskPhone(person.phone), verified: check.verified, expiresInSeconds: CODE_TTL_MS / 1000 };
  }

  function openApplication(id, statuses) {
    const app = typeof id === 'string' && /^[0-9a-f-]{36}$/.test(id) ? store.application(id) : null;
    if (!app || app.kind !== 'account' || !statuses.includes(app.status) || now() - app.createdAt > 86_400_000) {
      throw new ClientError(404, 'This application has expired. Please start again.', { code: 'APPLICATION_EXPIRED' });
    }
    return app;
  }

  async function resend({ applicationId }) {
    const app = openApplication(applicationId, ['code_sent']);
    await sendCode(app, app.data.person.phone);
    return { ok: true, sentTo: maskPhone(app.data.person.phone) };
  }

  async function verify({ applicationId, code }) {
    const app = openApplication(applicationId, ['code_sent', 'verified']);
    if (app.status === 'code_sent') {
      checkCode(app, code);
      store.updateApplication(app.id, { status: 'verified', data: { ...app.data, phone: app.data.person.phone } });
    }
    return verifiedView(store.application(app.id));
  }

  function checkCode(app, code) {
      const held = store.codeOf(app.id);
      if (held.code_tries >= MAX_CODE_TRIES) throw new ClientError(429, 'Too many wrong codes. Start again.', { code: 'TOO_MANY_TRIES' });
      if (now() > held.code_until) throw new ClientError(410, 'This code has expired. Ask for a new one.', { code: 'CODE_EXPIRED', field: 'code' });
      if (!store.codeMatches(app.id, String(code ?? '').trim(), held.code_hash)) {
        store.codeTried(app.id);
        const left = MAX_CODE_TRIES - held.code_tries - 1;
        throw new ClientError(422, left > 0 ? `That code is not right. ${left} ${left === 1 ? 'try' : 'tries'} left.` : 'Too many wrong codes. Start again.', { code: 'CODE_WRONG', field: 'code' });
      }
      store.clearCode(app.id);
  }

  /** The face check. For someone without the old phone it also proves the ID is theirs. */
  async function face({ applicationId, image }) {
    const app = openApplication(applicationId, ['code_sent', 'verified']);
    if (app.data.faceAt) return verifiedView(app);
    const tries = (app.data.faceTries ?? 0) + 1;
    if (tries > 5) throw new ClientError(429, 'The face check failed too many times. Please visit a branch with your ID.', { code: 'TOO_MANY_TRIES' });
    const r = await compliance.liveness({ image, bvn: app.data.bvn, nin: app.data.nin, purpose: 'account_opening', actor: 'internet-banking' });
    if (!r.passed) {
      if (r.code !== 'UNAVAILABLE') store.updateApplication(app.id, { data: { ...app.data, faceTries: tries } });
      throw new ClientError(r.code === 'UNAVAILABLE' ? 503 : 422, r.message, { code: `FACE_${r.code}`, field: 'face' });
    }
    store.clearCode(app.id);
    store.updateApplication(app.id, { status: 'verified', data: { ...app.data, faceAt: now() } });
    store.audit('application_face_passed', { detail: { application: app.id, insteadOfCode: app.status === 'code_sent' } });
    return verifiedView(store.application(app.id));
  }

  /** A different phone number from the one on the ID record: a code goes to it, and it is used once confirmed. */
  async function changePhone({ applicationId, phone, code }) {
    const app = openApplication(applicationId, ['verified']);
    if (code === undefined || code === null || code === '') {
      const digits = String(phone ?? '').replace(/\D/g, '').replace(/^234(?=\d{10}$)/, '0');
      if (!/^0[789][01]\d{8}$/.test(digits)) throw invalid('Enter an 11-digit Nigerian mobile number.', 'phone');
      await sendCode(app, digits);
      store.updateApplication(app.id, { data: { ...app.data, newPhone: digits } });
      return { ok: true, sentTo: maskPhone(digits) };
    }
    if (!app.data.newPhone) throw invalid('Enter your new phone number first.', 'phone');
    checkCode(app, code);
    store.updateApplication(app.id, { data: { ...app.data, phone: app.data.newPhone, newPhone: null } });
    return verifiedView(store.application(app.id));
  }

  function verifiedView(app) {
    const p = app.data.person;
    return {
      ok: true,
      person: { firstName: p.firstName, middleName: p.middleName, lastName: p.lastName, dateOfBirth: p.dateOfBirth, gender: p.gender, phone: app.data.phone ?? null, address: p.address ?? null },
      phoneConfirmed: !!app.data.phone,
      faceDone: !!app.data.faceAt,
      verified: app.data.verified,
      tier: 'Tier 1',
      nextTier: app.data.verified.length === 2 ? 'Add an ID document and your address after opening for Tier 2.' : 'Add your ' + (app.data.verified.includes('bvn') ? 'NIN' : 'BVN') + ', an ID document and your address after opening for Tier 2.'
    };
  }

  function checkDetails({ email, username, password, consent, address }) {
    if (consent !== true) throw invalid('Please agree to the terms and to us checking your BVN and NIN.', 'consent');
    if (!EMAIL.test(String(email ?? '')) || String(email).length > 254) throw invalid('Enter a valid email address.', 'email');
    if (!USERNAME.test(String(username ?? ''))) throw invalid('Usernames are 4-30 characters: lowercase letters, numbers, dots, dashes or underscores, starting with a letter.', 'username');
    const pw = String(password ?? '');
    if (pw.length < 12 || pw.length > 64 || !/[a-z]/.test(pw) || !/[A-Z]/.test(pw) || !/\d/.test(pw) || !/[^A-Za-z0-9]/.test(pw)) {
      throw invalid('Use 12 to 64 characters with an uppercase letter, a lowercase letter, a number and a symbol.', 'password');
    }
    if (pw.toLowerCase().includes(String(username).toLowerCase()) || pw.toLowerCase() === String(email).toLowerCase()) throw invalid("Your password can't contain your username or email.", 'password');
    if (address) {
      const line = String(address.line ?? '').trim();
      if (line && (line.length < 8 || line.length > 200)) throw invalid('Enter your full street address.', 'address');
    }
  }

  async function createCustomer({ person, bvn, nin, email, externalId, mobile, address }) {
    const r = await lookup();
    let made;
    try {
      made = await core.post('clients', {
        ...FMT, officeId: r.officeId, legalFormId: 1, firstname: person.firstName, middlename: person.middleName ?? undefined, lastname: person.lastName,
        dateOfBirth: person.dateOfBirth ?? undefined, genderId: person.gender ? r.gender[person.gender.toLowerCase()] : undefined,
        mobileNo: mobile ?? undefined, emailAddress: email ?? undefined, externalId, active: false, submittedOnDate: lagosToday(now())
      });
    } catch (error) {
      if (error instanceof CoreError && /mobile/i.test(error.message)) throw new ClientError(409, 'This phone number is already on another customer record. Please visit a branch.', { code: 'PHONE_IN_USE' });
      throw error;
    }
    const clientId = made.clientId ?? made.resourceId;
    for (const [type, number] of [[IDENTIFIER_TYPES.bvn, bvn], [IDENTIFIER_TYPES.nin, nin]]) {
      if (number) await core.post(`clients/${clientId}/identifiers`, { documentTypeId: r.idTypes[type], documentKey: number, status: 'Active', description: 'Checked online at opening' });
    }
    if (address?.line) await saveProfile(clientId, { residential_address: address.line.trim(), city: address.city?.trim() || null, state: address.state?.trim() || null, status: 'Address declared at opening' });
    return clientId;
  }

  async function saveProfile(clientId, values) {
    const table = COMPLIANCE_TABLES.kyc.name;
    const body = Object.fromEntries(Object.entries({ ...values, submitted_at: lagosNow(now()) }).filter(([, v]) => v !== undefined));
    try {
      await core.put(`datatables/${table}/${clientId}`, { ...body, ...DT });
    } catch (error) {
      if (!(error instanceof CoreError)) throw error;
      await core.post(`datatables/${table}/${clientId}`, { ...body, ...DT });
    }
  }

  async function openSavings(clientId, productId, externalId) {
    const r = await core.post('savingsaccounts', { ...FMT, clientId, productId, submittedOnDate: lagosToday(now()), externalId });
    const id = r.savingsId ?? r.resourceId;
    await core.post(`savingsaccounts/${id}?command=approve`, { ...FMT, approvedOnDate: lagosToday(now()) });
    await core.post(`savingsaccounts/${id}?command=activate`, { ...FMT, activatedOnDate: lagosToday(now()) });
    const a = await core.get(`savingsaccounts/${id}`);
    return { id, accountNo: a.accountNo };
  }

  /** Has compliance cleared this customer for activation (the row Fineract checks)? */
  async function cleared(clientId) {
    const rows = await core.get(`datatables/${COMPLIANCE_TABLES.clearance.name}/${clientId}`).catch(() => []);
    return Array.isArray(rows) ? rows.length > 0 : !!rows;
  }

  async function complete({ applicationId, email, username, password, consent, address }) {
    const app = openApplication(applicationId, ['verified', 'opening']);
    const d = { ...app.data, steps: { ...(app.data.steps ?? {}) } };
    const p = d.person;
    const save = (status = 'opening') => store.updateApplication(app.id, { status, data: d, clientId: d.steps.clientId });

    if (!d.steps.keycloakId) {
      if (compliance.liveness && !d.faceAt) throw new ClientError(409, 'Take the selfie check first.', { code: 'FACE_REQUIRED', field: 'face' });
      if (!d.phone) throw new ClientError(409, 'Confirm your phone number first.', { code: 'PHONE_REQUIRED', field: 'phone' });
      checkDetails({ email, username, password, consent, address });
      const name = String(username).toLowerCase();
      if (await keycloak.findUser(name)) throw new ClientError(409, 'This username is taken. Choose another.', { code: 'USERNAME_TAKEN', field: 'username' });
      if (await keycloak.emailTaken(String(email).toLowerCase())) throw new ClientError(409, 'This email is already used for internet banking. Sign in instead, or use another email.', { code: 'EMAIL_TAKEN', field: 'email' });
      const id = await keycloak.createUser({ username: name, email: String(email).toLowerCase(), firstName: p.firstName, lastName: p.lastName, enabled: false, requiredActions: ['CONFIGURE_TOTP'] });
      try {
        await keycloak.setPassword(id, password);
        await keycloak.addRealmRole(id, 'customer');
      } catch (error) {
        await keycloak.deleteUser(id).catch(() => {});
        throw error;
      }
      Object.assign(d, { email: String(email).toLowerCase(), username: name, address: address?.line ? address : null, consentAt: now() });
      d.steps.keycloakId = id;
      save();
    }
    if (!d.steps.clientId) {
      d.steps.clientId = await createCustomer({ person: p, bvn: d.bvn, nin: d.nin, email: d.email, mobile: d.phone ?? p.phone, address: d.address, externalId: `XMY-W-${app.id.slice(0, 8).toUpperCase()}` });
      save();
      await core.post(`clients/${d.steps.clientId}/notes`, { note: `Opened online: ${d.verified.map((x) => x.toUpperCase()).join(' and ')} verified${d.faceAt ? ', live selfie matched to the ID photo' : ''}, phone confirmed with a one-time code${d.phone !== p.phone ? ' (a new number, not the one on the ID record)' : ''}, consent given ${lagosNow(d.consentAt)}.` }).catch(() => {});
    }
    const review = await compliance.review(d.steps.clientId);
    store.audit('application_screened', { clientId: d.steps.clientId, detail: { application: app.id, result: review.result } });
    if (!review.gateOpen) {
      save('review');
      await notify.email(d.email, `Your ${settings.bankName} application`, `Hello ${p.firstName},\n\nThank you for applying. We need to finish a routine check before we open your account. We'll email you as soon as it's done, usually within one working day.\n\n${settings.bankName}`).catch(() => {});
      return { status: 'review', message: "We need to finish a routine check before we open your account. We'll email you when it's done, usually within one working day." };
    }
    return finish(store.application(app.id));
  }

  /** Activates the customer, opens the account and turns on their sign-in. Safe to run again. */
  async function finish(app) {
    const d = { ...app.data, steps: { ...(app.data.steps ?? {}) } };
    const r = await lookup();
    const clientId = d.steps.clientId;
    const client = await core.get(`clients/${clientId}`);
    if (!client.active) await core.post(`clients/${clientId}?command=activate`, { ...FMT, activationDate: lagosToday(now()) });
    if (!d.steps.account) {
      d.steps.account = await openSavings(clientId, r.products.adult, `XMY-WS-${app.id.slice(0, 8).toUpperCase()}`);
      store.updateApplication(app.id, { data: d });
    }
    if (!d.steps.fineractUser) {
      const pw = unusedPassword();
      await core.post('users', {
        username: d.steps.keycloakId, firstname: d.person.firstName, lastname: d.person.lastName, email: d.email, officeId: r.officeId,
        roles: [r.selfServiceRole], isSelfServiceUser: true, clients: [clientId], password: pw, repeatPassword: pw, sendPasswordToEmail: false
      });
      d.steps.fineractUser = true;
      store.updateApplication(app.id, { data: d });
    }
    await keycloak.setEnabled(d.steps.keycloakId, true);
    store.updateApplication(app.id, { status: 'open', data: d });
    store.audit('account_opened', { clientId, detail: { application: app.id, account: d.steps.account.accountNo } });
    await notify.email(d.email, `Welcome to ${settings.bankName}`,
      `Hello ${d.person.firstName},\n\nYour account is open.\n\nAccount number: ${d.steps.account.accountNo}\nAccount name: ${fullName(d.person)}\nUsername: ${d.username}\n\nSign in at ${settings.publicUrl}. The first time, you'll set up an authenticator app for sign-in codes.\n\nYour account starts at KYC Tier 1. To raise your limits, add your ${d.verified.length === 2 ? '' : (d.verified.includes('bvn') ? 'NIN, ' : 'BVN, ')}ID document and address under Profile > Account level.\n\n${settings.bankName}`
    ).catch((error) => log(`welcome email failed: ${error.message}`));
    return { status: 'open', accountNo: d.steps.account.accountNo, accountName: fullName(d.person), username: d.username };
  }

  // ------------------------------------------------------------ KYC tiers (signed-in customers)

  async function kyc(clientId) {
    const [standing, ids, profile, docs] = await Promise.all([
      compliance.standing(clientId),
      core.get(`clients/${clientId}/identifiers`),
      core.get(`datatables/${COMPLIANCE_TABLES.kyc.name}/${clientId}`).catch(() => []),
      core.get(`clients/${clientId}/documents`).catch(() => [])
    ]);
    const has = (type) => (ids ?? []).some((i) => i.documentType?.name === type && !/inactive/i.test(String(i.status ?? '')));
    const row = Array.isArray(profile) ? profile[0] ?? null : profile;
    const tier = standing.tier;
    const needs = [];
    if (tier === 'Unverified' || tier === 'Tier 1') {
      if (!has(IDENTIFIER_TYPES.bvn)) needs.push('bvn');
      if (!has(IDENTIFIER_TYPES.nin)) needs.push('nin');
      if (!row?.id_document_number) needs.push('id_document');
      if (!row?.residential_address) needs.push('address');
    } else if (tier === 'Tier 2' && !row?.address_proof_ref) needs.push('address_proof');
    return {
      tier,
      limits: { perTransfer: standing.perTransfer, daily: standing.daily, maxBalance: standing.maxBalance ?? null, usedToday: standing.usedToday },
      status: standing.status,
      has: { bvn: has(IDENTIFIER_TYPES.bvn), nin: has(IDENTIFIER_TYPES.nin), idDocument: !!row?.id_document_number, address: !!row?.residential_address, addressProof: !!row?.address_proof_ref },
      profile: row ? { idDocumentType: row.id_document_type ?? null, address: row.residential_address ?? null, city: row.city ?? null, state: row.state ?? null, status: row.status ?? null } : null,
      documents: (docs ?? []).map((x) => ({ name: x.name, fileName: x.fileName })),
      next: tier === 'Tier 3' ? null : tier === 'Tier 2' ? 'Tier 3' : 'Tier 2',
      needs,
      waitingForReview: tier === 'Tier 2' && !!row?.address_proof_ref,
      idDocumentTypes: ID_DOCUMENTS
    };
  }

  /** Puts a file (an ID or a utility bill) on the customer's Documents tab in Fineract. */
  async function upload(clientId, file, name) {
    const okType = /^(image\/(jpeg|png|webp)|application\/pdf)$/.test(file?.type ?? '');
    const bytes = typeof file?.data === 'string' ? Buffer.from(file.data, 'base64') : null;
    if (!okType || !bytes?.length) throw invalid('Upload a photo (JPEG, PNG) or a PDF.', 'file');
    if (bytes.length > 3 * 1024 * 1024) throw invalid('Files can be up to 3 MB.', 'file');
    const ext = { 'image/jpeg': 'jpg', 'image/png': 'png', 'image/webp': 'webp', 'application/pdf': 'pdf' }[file.type];
    const r = await core.upload(`clients/${clientId}/documents`, { name, description: 'Uploaded by the customer in internet banking' }, { filename: `${name.replace(/[^A-Za-z0-9]+/g, '-').toLowerCase()}.${ext}`, type: file.type, data: bytes });
    return String(r.resourceId ?? '');
  }

  async function submitKyc(clientId, body, actor) {
    const r = await lookup();
    const client = await core.get(`clients/${clientId}`);
    const me = { firstName: client.firstname, lastName: client.lastname, dateOfBirth: Array.isArray(client.dateOfBirth) ? client.dateOfBirth.map((n, i) => String(n).padStart(i ? 2 : 4, '0')).join('-') : null };
    const done = [];
    // A new BVN or NIN must be this customer's own.
    for (const type of ['bvn', 'nin']) {
      const number = cleanId(body?.[type]);
      if (!number) continue;
      if (!/^\d{11}$/.test(number)) throw invalid(`A ${type.toUpperCase()} has 11 digits.`, type);
      const check = await compliance.lookup({ [type]: number, purpose: 'kyc_upgrade', actor, clientId });
      if (!check.ok || !check.person) throw new ClientError(422, check.problems?.[0]?.message ?? `We couldn't verify this ${type.toUpperCase()}.`, { code: 'ID_NOT_VERIFIED', field: type });
      const sameName = [me.firstName, me.lastName].every((n) => [check.person.firstName, check.person.middleName, check.person.lastName].join(' ').toLowerCase().includes(String(n).toLowerCase()));
      if (!sameName || (me.dateOfBirth && check.person.dateOfBirth && me.dateOfBirth !== check.person.dateOfBirth)) {
        throw new ClientError(422, `This ${type.toUpperCase()} is registered to someone else: the name or date of birth doesn't match your account.`, { code: 'ID_MISMATCH', field: type });
      }
      const other = await existingCustomer(number);
      if (other && other.clientId !== clientId) throw new ClientError(409, `This ${type.toUpperCase()} is already on another customer's record. Please visit a branch.`, { code: 'ID_IN_USE', field: type });
      if (!other) await core.post(`clients/${clientId}/identifiers`, { documentTypeId: r.idTypes[IDENTIFIER_TYPES[type]], documentKey: number, status: 'Active', description: 'Added in internet banking' });
      done.push(type.toUpperCase());
    }
    const values = {};
    if (body?.idDocument) {
      const doc = body.idDocument;
      if (!ID_DOCUMENTS.includes(doc.type)) throw invalid('Choose the type of ID.', 'idDocumentType');
      const number = String(doc.number ?? '').trim().toUpperCase();
      if (!/^[A-Z0-9-]{5,20}$/.test(number)) throw invalid('Enter the ID number as printed on it.', 'idDocumentNumber');
      if (doc.expiry && (!/^\d{4}-\d{2}-\d{2}$/.test(doc.expiry) || doc.expiry < lagosToday(now()))) throw invalid('This ID has expired. Use a valid one.', 'idDocumentExpiry');
      values.id_document_type = doc.type;
      values.id_document_number = number;
      values.id_document_expiry = doc.expiry || null;
      values.id_document_ref = await upload(clientId, doc.file, `${doc.type} ${number.slice(-4)}`);
      done.push(doc.type);
    }
    if (body?.address) {
      const line = String(body.address.line ?? '').trim();
      if (line.length < 8 || line.length > 200) throw invalid('Enter your full street address.', 'address');
      values.residential_address = line;
      values.city = String(body.address.city ?? '').trim().slice(0, 60) || null;
      values.state = String(body.address.state ?? '').trim().slice(0, 40) || null;
      done.push('address');
    }
    if (body?.addressProof) {
      const type = String(body.addressProof.type ?? '').trim();
      if (!/^(Utility bill|Bank statement|Tenancy agreement|Tax receipt)$/.test(type)) throw invalid('Choose the type of document.', 'addressProofType');
      values.address_proof_type = type;
      values.address_proof_ref = await upload(clientId, body.addressProof.file, `Proof of address - ${type}`);
      done.push('proof of address');
    }
    if (!done.length) throw invalid('Add at least one of the items asked for.');
    if (Object.keys(values).length) {
      values.status = values.address_proof_ref ? 'Proof of address submitted: waiting for compliance review (Tier 3)' : 'Submitted online';
      await saveProfile(clientId, values);
    }
    if (values.address_proof_ref) {
      await core.post(`clients/${clientId}/notes`, { note: 'KYC: proof of address uploaded in internet banking. To grant Tier 3, check it on the Documents tab and set Tier 3 on the xmylo_compliance_review tab.' }).catch(() => {});
    }
    const before = (await compliance.standing(clientId)).tier;
    const after = (await compliance.review(clientId)).tier;
    store.audit('kyc_submitted', { actor, clientId, detail: { items: done, before, after } });
    return { added: done, tierBefore: before, tier: after, upgraded: after !== before, ...(await kyc(clientId)) };
  }

  // ------------------------------------------------------------ children's accounts

  async function minorLookup({ guardianId, nin, actor }) {
    const number = cleanId(nin);
    if (!number || !/^\d{11}$/.test(number)) throw invalid("Enter the child's 11-digit NIN.", 'nin');
    const check = await compliance.lookup({ nin: number, purpose: 'minor_onboarding', actor, clientId: guardianId });
    if (!check.ok || !check.person) throw new ClientError(422, check.problems?.[0]?.message ?? "We couldn't verify this NIN.", { code: 'ID_NOT_VERIFIED', field: 'nin' });
    if (check.person.age === null || check.person.age >= 18) throw new ClientError(422, 'This NIN belongs to someone aged 18 or over. They can open their own account.', { code: 'NOT_A_MINOR', field: 'nin' });
    const p = check.person;
    return { nin: number, person: { firstName: p.firstName, middleName: p.middleName, lastName: p.lastName, dateOfBirth: p.dateOfBirth, gender: p.gender, age: p.age } };
  }

  async function openMinor({ guardianId, nin, relationship, consent, actor }, mandates) {
    if (consent !== true) throw invalid("Please confirm you are the child's parent or legal guardian.", 'consent');
    if (!['Mother', 'Father', 'Legal guardian'].includes(relationship)) throw invalid('Choose your relationship to the child.', 'relationship');
    const standing = await compliance.standing(guardianId);
    if (standing.tier === 'Unverified' || standing.status === 'restricted') throw new ClientError(403, "To open a child's account, your own account must be verified (at least Tier 1).", { code: 'GUARDIAN_NOT_VERIFIED' });
    const { nin: number, person } = await minorLookup({ guardianId, nin, actor });
    const already = await existingCustomer(number);
    if (already) throw new ClientError(409, `${person.firstName} already has an account with ${settings.bankName}. Please visit a branch to be added as their guardian.`, { code: 'ALREADY_CUSTOMER' });
    const r = await lookup();
    const guardian = await core.get(`clients/${guardianId}`);
    const childId = await createCustomer({ person, nin: number, externalId: `XMY-M-${String(Date.now()).slice(-8)}${randomInt(10, 99)}` });
    const majority = person.dateOfBirth ? `${Number(person.dateOfBirth.slice(0, 4)) + 18}${person.dateOfBirth.slice(4)}` : null;
    await core.post(`datatables/${HUB_TABLES.guardian.name}/${childId}`, { ...DT, guardian_client_id: guardianId, guardian_name: guardian.displayName, relationship, consent_at: lagosNow(now()), majority_on: majority });
    await core.post(`clients/${childId}/notes`, { note: `Child's account opened online by ${guardian.displayName} (${relationship}). NIN verified. The guardian operates the account until ${majority ?? 'the child turns 18'}.` }).catch(() => {});
    const app = store.createApplication({ kind: 'minor', status: 'opening', data: { guardianId, guardianName: guardian.displayName, guardianEmail: guardian.emailAddress ?? null, person, relationship, steps: { clientId: childId } } });
    store.updateApplication(app, { clientId: childId });
    const review = await compliance.review(childId);
    if (!review.gateOpen) {
      store.updateApplication(app, { status: 'review' });
      return { status: 'review', message: `We need to finish a routine check before we open ${person.firstName}'s account. We'll let you know.` };
    }
    return finishMinor(store.application(app), mandates);
  }

  async function finishMinor(app, mandates) {
    const d = { ...app.data, steps: { ...app.data.steps } };
    const r = await lookup();
    const client = await core.get(`clients/${d.steps.clientId}`);
    if (!client.active) await core.post(`clients/${d.steps.clientId}?command=activate`, { ...FMT, activationDate: lagosToday(now()) });
    if (!d.steps.account) {
      d.steps.account = await openSavings(d.steps.clientId, r.products.minor, `XMY-MS-${app.id.slice(0, 8).toUpperCase()}`);
      store.updateApplication(app.id, { data: d });
    }
    await mandates.register({
      accountId: d.steps.account.id, kind: 'minor', ownerId: d.steps.clientId,
      signatories: [{ clientId: d.guardianId, role: 'guardian', name: d.guardianName }], rule: { type: 'any' },
      label: `${fullName(d.person)} (child)`, until: d.person.dateOfBirth ? `${Number(d.person.dateOfBirth.slice(0, 4)) + 18}${d.person.dateOfBirth.slice(4)}` : null
    });
    store.updateApplication(app.id, { status: 'open', data: d });
    store.audit('minor_account_opened', { clientId: d.steps.clientId, detail: { guardian: d.guardianId, account: d.steps.account.accountNo } });
    if (d.guardianEmail) {
      await notify.email(d.guardianEmail, `${d.person.firstName}'s account is open`, `Hello,\n\n${fullName(d.person)}'s account is open.\nAccount number: ${d.steps.account.accountNo}\n\nYou'll find it under "Accounts you manage" in internet banking. Anyone can pay into it; only you can move money out until ${d.person.firstName} turns 18.\n\n${settings.bankName}`).catch(() => {});
    }
    return { status: 'open', accountNo: d.steps.account.accountNo, accountName: fullName(d.person) };
  }

  // ------------------------------------------------------------ applications waiting for compliance

  /** Finishes applications whose customer compliance has since cleared, and tidies up stale ones. */
  async function resumeWaiting(mandates) {
    store.expireApplications(now() - 86_400_000);
    let finished = 0;
    for (const app of store.applicationsWaiting(['review', 'opening'])) {
      const clientId = app.data?.steps?.clientId;
      if (!clientId) continue;
      try {
        if (app.status === 'opening' && now() - app.updatedAt < 5 * 60_000) continue; // still being worked on
        if (!(await cleared(clientId))) continue;
        if (app.kind === 'account') await finish(app);
        else if (app.kind === 'minor') await finishMinor(app, mandates);
        else continue;
        finished++;
      } catch (error) {
        log(`application ${app.id}: ${error.message}`);
      }
    }
    return finished;
  }

  return { start, resend, verify, face, changePhone, complete, kyc, submitKyc, minorLookup, openMinor, resumeWaiting, lookup, openSavings, existingCustomer };
}
