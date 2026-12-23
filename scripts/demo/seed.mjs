#!/usr/bin/env node
// Loads demo products, staff, customers and their sign-ins into a local Xmylo stack.
// Safe to re-run: anything that already exists is left alone, including passwords and authenticator apps.
//
//   node scripts/demo/seed.mjs        (./scripts/xmylo.sh seed runs it with the right settings)
//
// Fineract is called with a Keycloak token for the xmylo-ops service login (Fineract no longer accepts
// passwords). Sign-in passwords live in Keycloak only.
//
// Env: FINERACT_URL (default https://localhost:8443), XMYLO_TENANT (default), KEYCLOAK_URL (default
//      http://localhost:4203), XMYLO_OPS_CLIENT_SECRET, KEYCLOAK_ADMIN_USER / KEYCLOAK_ADMIN_PASSWORD,
//      FINERACT_ADMIN_USER / FINERACT_ADMIN_PASSWORD (the bank's own administrator sign-in),
//      XMYLO_DB_CONTAINER (default xmylo-fineract-db, used for the demo beneficiary only),
//      XMYLO_COMPLIANCE_CLIENT_SECRET / XMYLO_COMPLIANCE_HOOK_KEY (the compliance service's login and webhook),
//      XMYLO_HUB_CLIENT_SECRET (the integration hub's login).
import https from 'node:https';
import { readFileSync } from 'node:fs';
import { execFileSync } from 'node:child_process';
import { createHmac, pbkdf2Sync, randomBytes } from 'node:crypto';
import * as demo from './demo-data.mjs';
import { CODES, DATATABLES, HOOK_EVENTS, IDENTIFIER_TYPES, SERVICE_PERMISSIONS } from '../../apps/compliance/server/schema.mjs';
import { FEE_CHARGE, GL_ACCOUNTS as HUB_GL_ACCOUNTS, HUB_PERMISSIONS, HUB_TABLES, ID_DOCUMENTS, PAYMENT_TYPES as HUB_PAYMENT_TYPES } from '../../apps/hub/server/schema.mjs';

const LOCAL = ['localhost', '127.0.0.1', '[::1]', 'fineract', 'keycloak'];
const base = new URL(process.env.FINERACT_URL ?? 'https://localhost:8443');
const keycloak = new URL(process.env.KEYCLOAK_URL ?? 'http://localhost:4203');
for (const url of [base, keycloak]) {
  if (!LOCAL.includes(url.hostname)) {
    console.error(`Refusing to load demo data into ${url.hostname}: local stacks only.`);
    process.exit(1);
  }
}
const realm = 'xmylo';
const need = (name) => process.env[name] || (console.error(`${name} is not set. Run ./scripts/xmylo.sh seed, which reads it from .env.fineract.`), process.exit(1));
const opsSecret = need('XMYLO_OPS_CLIENT_SECRET');
const kcAdmin = [process.env.KEYCLOAK_ADMIN_USER || 'admin', need('KEYCLOAK_ADMIN_PASSWORD')];
const bankAdmin = [process.env.FINERACT_ADMIN_USER || 'xmylo', need('FINERACT_ADMIN_PASSWORD')];
const complianceSecret = need('XMYLO_COMPLIANCE_CLIENT_SECRET');
const hookMaster = need('XMYLO_COMPLIANCE_HOOK_KEY');
const hubSecret = need('XMYLO_HUB_CLIENT_SECRET');
const tenant = process.env.XMYLO_TENANT ?? 'default';
const dbContainer = process.env.XMYLO_DB_CONTAINER ?? 'xmylo-fineract-db';
const agent = new https.Agent({ rejectUnauthorized: false, keepAlive: true }); // local self-signed certificate

/** Gets a token from Keycloak and keeps it until shortly before it expires. */
function tokenSource(realmName, form, explain) {
  let held = { token: null, until: 0 };
  return async () => {
    if (Date.now() < held.until) return held.token;
    const res = await fetch(new URL(`realms/${realmName}/protocol/openid-connect/token`, keycloak), { method: 'POST', body: new URLSearchParams(form) })
      .catch(() => null);
    if (!res) throw new Error(`Keycloak at ${keycloak.origin} is not answering. Is the stack up (./scripts/xmylo.sh up)?`);
    const body = await res.json().catch(() => ({}));
    if (!res.ok) throw new Error(`${explain} (${body.error_description ?? body.error ?? res.status})`);
    held = { token: body.access_token, until: Date.now() + (body.expires_in - 20) * 1000 };
    return held.token;
  };
}
const opsToken = tokenSource(realm, { grant_type: 'client_credentials', client_id: 'xmylo-ops', client_secret: opsSecret },
  'Keycloak refused the xmylo-ops service login. XMYLO_OPS_CLIENT_SECRET must match the secret Keycloak imported on its first start');
const adminToken = tokenSource('master', { grant_type: 'password', client_id: 'admin-cli', username: kcAdmin[0], password: kcAdmin[1] },
  'Keycloak refused the admin console login. Check KEYCLOAK_ADMIN_USER / KEYCLOAK_ADMIN_PASSWORD in .env.fineract');

async function call(method, path, body) {
  const token = await opsToken();
  return new Promise((resolve, reject) => {
    const req = https.request(new URL(`/fineract-provider/api/v1/${path}`, base), {
      method, agent,
      headers: { 'Fineract-Platform-TenantId': tenant, 'Content-Type': 'application/json', Authorization: `Bearer ${token}` }
    }, (res) => {
      let text = '';
      res.on('data', (c) => (text += c)).on('end', () => {
        let data = null;
        try { data = text ? JSON.parse(text) : null; } catch { /* not JSON: keep the text for the message */ }
        if (res.statusCode < 400) return resolve(data);
        if (res.statusCode === 401 && path === 'offices') {
          return reject(new Error('Fineract refused the xmylo-ops token. ./scripts/xmylo.sh seed creates the xmylo-ops Fineract user first; is Fineract running with Keycloak sign-in?'));
        }
        const detail = data?.errors?.map((e) => e.defaultUserMessage ?? e.developerMessage).join('; ') || data?.defaultUserMessage || text;
        reject(Object.assign(new Error(`${method} ${path} -> ${res.statusCode}: ${detail}`), { status: res.statusCode }));
      });
    });
    req.on('error', reject);
    if (body) req.write(JSON.stringify(body));
    req.end();
  });
}
const get = (p) => call('GET', p);
const post = (p, b) => call('POST', p, b);
const put = (p, b) => call('PUT', p, b);

async function keycloakAdmin(method, path, body) {
  const res = await fetch(new URL(`admin/realms/${realm}${path}`, keycloak), {
    method, headers: { Authorization: `Bearer ${await adminToken()}`, 'Content-Type': 'application/json' }, body: body && JSON.stringify(body)
  });
  const text = await res.text();
  if (!res.ok) throw new Error(`Keycloak ${method} ${path} -> ${res.status}: ${text.slice(0, 300)}`);
  return text ? JSON.parse(text) : null;
}

/**
 * A Keycloak password credential, hashed here (PBKDF2-SHA512, Keycloak's own format) so the password itself
 * never travels. Keycloak does not apply its password policy to hashed imports, which is how the
 * administrator's short password gets in: the policy still applies whenever anyone changes a password.
 */
function hashedPassword(password) {
  const salt = randomBytes(16);
  const iterations = 210000;
  return {
    type: 'password', temporary: false,
    secretData: JSON.stringify({ value: pbkdf2Sync(password, salt, iterations, 64, 'sha512').toString('base64'), salt: salt.toString('base64'), additionalParameters: {} }),
    credentialData: JSON.stringify({ hashIterations: iterations, algorithm: 'pbkdf2-sha512', additionalParameters: {} })
  };
}

/** A Fineract password nobody knows: Fineract still wants one on every user, but sign-in happens in Keycloak. */
function unusedPassword() {
  for (;;) {
    const p = `Xm-${randomBytes(18).toString('base64url')}-9a`;
    if (!/(.)\1/.test(p)) return p; // Fineract's policy refuses repeated characters such as "aa"
  }
}

const fmt = { locale: 'en', dateFormat: 'yyyy-MM-dd' };
const iso = (a) => a.map((n, i) => String(n).padStart(i ? 2 : 4, '0')).join('-');
const log = (what, name, made) => console.log(`${made ? '  + created ' : '  = exists  '} ${what}: ${name}`);

/** Returns the id of a matching record, creating it when absent. */
async function ensure(what, name, list, match, create) {
  const found = list.find(match);
  const id = found ? found.id : (await create()).resourceId;
  log(what, name, !found);
  return id;
}

// --- institution -----------------------------------------------------------------------------
console.log('Institution');
const { selectedCurrencyOptions } = await get('currencies?fields=selectedCurrencyOptions');
const currencies = selectedCurrencyOptions.map((c) => c.code);
if (!currencies.includes('NGN')) await put('currencies', { currencies: [...currencies, 'NGN'] });
log('currency', 'NGN', !currencies.includes('NGN'));

const officeId = await ensure('branch', demo.branch.name, await get('offices'), (o) => o.externalId === demo.branch.externalId,
  () => post('offices', { ...fmt, name: demo.branch.name, externalId: demo.branch.externalId, openingDate: demo.branch.openingDate, parentId: 1 }));

const glList = await get('glaccounts');
const gl = Object.fromEntries(glList.map((a) => [a.glCode, a.id]));
for (const a of demo.glAccounts) {
  gl[a.glCode] = await ensure('GL account', `${a.glCode} ${a.name}`, glList, (g) => g.glCode === a.glCode,
    () => post('glaccounts', { name: a.name, glCode: a.glCode, type: a.type, usage: 1, manualEntriesAllowed: true }));
}
// Settlement accounts for interbank transfers and bills: what NIBSS or the provider owes the bank, or the
// bank owes them, until the day's settlement.
for (const a of HUB_GL_ACCOUNTS) {
  gl[a.glCode] = await ensure('GL account', `${a.glCode} ${a.name}`, glList, (g) => g.glCode === a.glCode,
    () => post('glaccounts', { name: a.name, glCode: a.glCode, type: a.type, usage: 1, manualEntriesAllowed: true }));
}
for (const code of ['1000', '1100', '1200', '2000', '3000', '3100', '3200', '4000', '4200']) {
  if (!gl[code]) throw new Error(`GL account ${code} is missing; load the chart of accounts first.`);
}
// 200 = liability transfer: the control account Fineract posts to when money moves between savings accounts.
await ensure('financial activity', 'Liability transfer', await get('financialactivityaccounts'), (f) => f.financialActivityData.id === 200,
  () => post('financialactivityaccounts', { financialActivityId: 200, glAccountId: gl['2300'] }));

const ptList = await get('paymenttypes');
const paymentType = {};
for (const p of [...demo.paymentTypes, ...HUB_PAYMENT_TYPES.map(({ gl: _gl, ...t }) => t)]) {
  paymentType[p.name] = await ensure('payment type', p.name, ptList, (x) => x.name === p.name, () => post('paymenttypes', p));
}
// Postings with these payment types go to the settlement accounts instead of the cash account.
const fundSourceMappings = HUB_PAYMENT_TYPES.map((t) => ({ paymentTypeId: paymentType[t.name], fundSourceAccountId: gl[t.gl] }));

// The interbank transfer fee, added to the account by the hub for each transfer (amount set per transfer).
const chargeList = await get('charges');
await ensure('charge', FEE_CHARGE.name, chargeList, (c) => c.name === FEE_CHARGE.name, () => post('charges', {
  locale: 'en', name: FEE_CHARGE.name, currencyCode: 'NGN', chargeAppliesTo: 2, chargeTimeType: 2, chargeCalculationType: 1,
  amount: FEE_CHARGE.amount, active: true, penalty: false
}));

// --- products --------------------------------------------------------------------------------
console.log('Products');
const spList = await get('savingsproducts');
const savingsProduct = {};
const savingsAccounting = {
  accountingRule: 2,
  savingsReferenceAccountId: gl['1000'], overdraftPortfolioControlId: gl['1250'], savingsControlAccountId: gl['2000'],
  transfersInSuspenseAccountId: gl['2300'], interestOnSavingsAccountId: gl['4000'], writeOffAccountId: gl['4200'],
  incomeFromFeeAccountId: gl['3100'], incomeFromPenaltyAccountId: gl['3200'], incomeFromInterestId: gl['3000'],
  paymentChannelToFundSourceMappings: fundSourceMappings
};
for (const p of demo.savingsProducts) {
  const existing = spList.find((x) => x.name === p.name);
  savingsProduct[p.key] = await ensure('savings product', p.name, spList, (x) => x.name === p.name, () => post('savingsproducts', {
    locale: 'en', name: p.name, shortName: p.shortName, description: p.description, currencyCode: 'NGN', digitsAfterDecimal: 2, inMultiplesOf: 0,
    nominalAnnualInterestRate: p.rate, interestCompoundingPeriodType: 1, interestPostingPeriodType: 4, interestCalculationType: 1,
    interestCalculationDaysInYearType: 365, ...savingsAccounting
  }));
  if (existing) {
    const mapped = new Set(((await get(`savingsproducts/${existing.id}`)).paymentChannelToFundSourceMappings ?? []).map((m) => m.paymentType?.id));
    if (!fundSourceMappings.every((m) => mapped.has(m.paymentTypeId))) {
      await put(`savingsproducts/${existing.id}`, { locale: 'en', ...savingsAccounting });
      log('settlement accounts on', p.name, true);
    }
  }
}
const lp = demo.loanProduct;
const loanProductId = await ensure('loan product', lp.name, await get('loanproducts'), (x) => x.name === lp.name, () => post('loanproducts', {
  ...fmt, name: lp.name, shortName: lp.shortName, description: lp.description, currencyCode: 'NGN', digitsAfterDecimal: 2, inMultiplesOf: 0,
  minPrincipal: lp.minPrincipal, principal: lp.principal, maxPrincipal: lp.maxPrincipal,
  minNumberOfRepayments: lp.minRepayments, numberOfRepayments: lp.repayments, maxNumberOfRepayments: lp.maxRepayments,
  repaymentEvery: 1, repaymentFrequencyType: 2, interestRatePerPeriod: lp.ratePerMonth, interestRateFrequencyType: 2,
  amortizationType: 1, interestType: 0, interestCalculationPeriodType: 1,
  transactionProcessingStrategyCode: 'mifos-standard-strategy', // engine constant, not a label
  daysInYearType: 1, daysInMonthType: 1, isInterestRecalculationEnabled: false, includeInBorrowerCycle: false, useBorrowerCycle: false,
  accountingRule: 2, fundSourceAccountId: gl['1100'], loanPortfolioAccountId: gl['1200'], interestOnLoanAccountId: gl['3000'],
  incomeFromFeeAccountId: gl['3100'], incomeFromPenaltyAccountId: gl['3200'], incomeFromRecoveryAccountId: gl['3300'],
  writeOffAccountId: gl['4200'], transfersInSuspenseAccountId: gl['1500'], overpaymentLiabilityAccountId: gl['2400']
}));

// --- compliance setup ------------------------------------------------------------------------
// What the compliance service (apps/compliance) keeps in Fineract: BVN / NIN identifier types, the
// officer's decision and KYC tier lists, three datatables on the customer, and Fineract's own check that
// refuses to activate a customer until the service has cleared them.
console.log('Compliance setup');
const codeList = await get('codes');
async function ensureCodeValues(codeId, values) {
  const existing = await get(`codes/${codeId}/codevalues`);
  const ids = {};
  for (const [i, v] of values.entries()) {
    ids[v] = await ensure('code value', v, existing, (x) => x.name === v, () => post(`codes/${codeId}/codevalues`, { name: v, position: i + 1, isActive: true }));
  }
  return ids;
}
// BVN and NIN, and the ID documents customers can show for KYC Tier 2.
const identifierType = await ensureCodeValues(codeList.find((c) => c.name === 'Customer Identifier').id, [...Object.values(IDENTIFIER_TYPES), ...ID_DOCUMENTS]);
const codeValue = {};
for (const c of Object.values(CODES)) {
  const id = await ensure('code', c.name, codeList, (x) => x.name === c.name, () => post('codes', { name: c.name }));
  codeValue[c.name] = await ensureCodeValues(id, c.values);
}
const tableNames = (await get('datatables')).map((d) => ({ name: d.registeredTableName }));
for (const t of Object.values(DATATABLES)) {
  await ensure('datatable', t.name, tableNames, (x) => x.name === t.name, async () => {
    await post('datatables', { datatableName: t.name, apptableName: 'm_client', entitySubType: 'PERSON', multiRow: false, columns: t.columns });
    return {};
  });
}
// The hub's: who operates a child's account (on the child), and the mandate on joint and corporate accounts.
for (const t of Object.values(HUB_TABLES)) {
  await ensure('datatable', t.name, tableNames, (x) => x.name === t.name, async () => {
    await post('datatables', { datatableName: t.name, apptableName: t.apptable, ...(t.apptable === 'm_client' ? { entitySubType: 'PERSON' } : {}), multiRow: false, columns: t.columns });
    return {};
  });
}
const checks = (await get('entityDatatableChecks?offset=0&limit=200')).pageItems ?? [];
await ensure('activation check', `needs ${DATATABLES.clearance.name}`, checks,
  (c) => c.datatableName === DATATABLES.clearance.name && (c.status?.id ?? c.status) === 300,
  () => post('entityDatatableChecks', { entity: 'm_client', status: 300, datatableName: DATATABLES.clearance.name }));

/** Adds the customer's BVN and NIN as Fineract customer identifiers. */
async function ensureIdentifiers(clientId, c) {
  const existing = await get(`clients/${clientId}/identifiers`);
  for (const [type, number] of [[IDENTIFIER_TYPES.bvn, c.bvn], [IDENTIFIER_TYPES.nin, c.nin]]) {
    if (!number) continue;
    await ensure(type, `•••••••${number.slice(-4)}`, existing, (x) => x.documentType?.name === type, () =>
      post(`clients/${clientId}/identifiers`, { documentTypeId: identifierType[type], documentKey: number, status: 'Active', description: 'Demo data' }));
  }
}

/** The KYC tier a compliance officer would set after checking documents. */
async function ensureKycTier(clientId, tier) {
  if (!tier) return;
  const rows = await get(`datatables/${DATATABLES.review.name}/${clientId}?genericResultSet=false`);
  if (!rows?.length) await post(`datatables/${DATATABLES.review.name}/${clientId}`, { [`${CODES.tier.name}_cd_kyc_tier`]: codeValue[CODES.tier.name][tier], locale: 'en' });
  log('KYC tier', tier, !rows?.length);
}

// --- staff -----------------------------------------------------------------------------------
console.log('Staff');
let roles = await get('roles');
async function setPermissions(roleId, wanted, removed = []) {
  const { permissionUsageData } = await get(`roles/${roleId}/permissions`);
  const known = new Map(permissionUsageData.map((p) => [p.code, p.selected]));
  const unknown = wanted.filter((c) => !known.has(c));
  if (unknown.length) console.warn(`    ! not in this Fineract build, skipped: ${unknown.join(', ')}`);
  const changes = [...wanted.filter((c) => known.get(c) === false).map((c) => [c, true]), ...removed.filter((c) => known.get(c)).map((c) => [c, false])];
  if (changes.length) await put(`roles/${roleId}/permissions`, { permissions: Object.fromEntries(changes) });
}
for (const r of Object.values(demo.staffRoles)) {
  const id = await ensure('role', r.name, roles, (x) => x.name === r.name, () => post('roles', { name: r.name, description: r.description }));
  await setPermissions(id, r.permissions);
}
const svc = demo.complianceService;
const svcRole = await ensure('role', svc.roleName, roles, (x) => x.name === svc.roleName, () => post('roles', { name: svc.roleName, description: svc.roleDescription }));
await setPermissions(svcRole, SERVICE_PERMISSIONS);
const hub = demo.hubService;
const hubRole = await ensure('role', hub.roleName, roles, (x) => x.name === hub.roleName, () => post('roles', { name: hub.roleName, description: hub.roleDescription }));
await setPermissions(hubRole, HUB_PERMISSIONS);
roles = await get('roles');
const roleId = (name) => roles.find((r) => r.name === name).id;

const users = await get('users');
for (const u of demo.staffUsers) {
  await ensure('staff login', u.username, users, (x) => x.username === u.username, () => post('users', {
    username: u.username, firstname: u.firstname, lastname: u.lastname, ...(() => { const p = unusedPassword(); return { password: p, repeatPassword: p }; })(),
    email: `${u.username}@xmylo.test`, sendPasswordToEmail: false, officeId: u.role === 'Super user' ? 1 : officeId, roles: [roleId(u.role)]
  }));
}
await ensure('service login', svc.username, users, (x) => x.username === svc.username, () => post('users', {
  username: svc.username, firstname: 'Xmylo', lastname: 'Compliance service', ...(() => { const p = unusedPassword(); return { password: p, repeatPassword: p }; })(),
  email: `${svc.username}@xmylo.test`, sendPasswordToEmail: false, officeId: 1, roles: [svcRole]
}));

await ensure('service login', hub.username, users, (x) => x.username === hub.username, () => post('users', {
  username: hub.username, firstname: 'Xmylo', lastname: 'Integration hub', ...(() => { const p = unusedPassword(); return { password: p, repeatPassword: p }; })(),
  email: `${hub.username}@xmylo.test`, sendPasswordToEmail: false, officeId: 1, roles: [hubRole]
}));

// --- customers -------------------------------------------------------------------------------
const ssRole = roles.find((r) => r.name === 'Self Service User');
if (ssRole.disabled) await post(`roles/${ssRole.id}?command=enable`);
log('internet banking role', ssRole.name, ssRole.disabled);
await setPermissions(ssRole.id, demo.selfServicePermissions, demo.selfServicePermissionsRemoved);

const savingsByExternalId = {};
for (const c of demo.customers) {
  const name = `${c.firstname} ${c.lastname}`;
  console.log(`Customer ${name}`);
  const clients = (await get(`clients?externalId=${c.externalId}`)).pageItems;
  const clientId = await ensure('customer', c.externalId, clients, (x) => x.externalId === c.externalId, async () => {
    const made = await post('clients', {
      ...fmt, officeId, legalFormId: 1, firstname: c.firstname, lastname: c.lastname, externalId: c.externalId, mobileNo: c.mobileNo, dateOfBirth: c.dateOfBirth,
      emailAddress: c.email, active: false, submittedOnDate: c.activationDate
    });
    // Fineract only activates a customer the compliance service has cleared. These customers are fictional,
    // so the seed clears them itself; the service screens them right afterwards like anyone else.
    await post(`datatables/${DATATABLES.clearance.name}/${made.clientId}`, {
      cleared_at: `${c.activationDate} 09:00:00`, basis: 'Demo data loaded by the seed', ...fmt, dateTimeFormat: 'yyyy-MM-dd HH:mm:ss'
    });
    await post(`clients/${made.clientId}?command=activate`, { ...fmt, activationDate: c.activationDate });
    return made;
  });
  await ensureIdentifiers(clientId, c);
  await ensureKycTier(clientId, c.kycTier);
  const accounts = await get(`clients/${clientId}/accounts`);

  for (const s of c.savings) {
    const opened = s.transactions[0][0];
    let isNew = false;
    const id = await ensure('savings account', s.externalId, accounts.savingsAccounts ?? [], (x) => x.externalId === s.externalId, () => {
      isNew = true;
      return post('savingsaccounts', { ...fmt, clientId, productId: savingsProduct[s.product], externalId: s.externalId, submittedOnDate: opened });
    });
    if (isNew) {
      await post(`savingsaccounts/${id}?command=approve`, { ...fmt, approvedOnDate: opened });
      await post(`savingsaccounts/${id}?command=activate`, { ...fmt, activatedOnDate: opened });
      for (const [date, amount, type] of s.transactions) {
        await post(`savingsaccounts/${id}/transactions?command=${amount > 0 ? 'deposit' : 'withdrawal'}`, {
          ...fmt, transactionDate: date, transactionAmount: Math.abs(amount), paymentTypeId: paymentType[type]
        });
      }
      await post(`savingsaccounts/${id}?command=postInterest`, {});
    }
    savingsByExternalId[s.externalId] = await get(`savingsaccounts/${id}`);
  }

  for (const l of c.loans) {
    let isNew = false;
    const terms = {
      ...fmt, clientId, productId: loanProductId, loanType: 'individual', principal: l.principal, loanTermFrequency: l.months, loanTermFrequencyType: 2,
      numberOfRepayments: l.months, repaymentEvery: 1, repaymentFrequencyType: 2, interestRatePerPeriod: lp.ratePerMonth, amortizationType: 1,
      interestType: 0, interestCalculationPeriodType: 1, transactionProcessingStrategyCode: 'mifos-standard-strategy',
      expectedDisbursementDate: l.disbursed ?? '2026-12-14', submittedOnDate: l.submitted, externalId: l.externalId
    };
    const id = await ensure('loan', l.externalId, accounts.loanAccounts ?? [], (x) => x.externalId === l.externalId, async () => {
      isNew = true;
      const r = await post('loans', terms);
      return { resourceId: r.loanId ?? r.resourceId };
    });
    if (isNew && l.disbursed) {
      await post(`loans/${id}?command=approve`, { ...fmt, approvedOnDate: l.submitted, approvedLoanAmount: l.principal, expectedDisbursementDate: l.disbursed });
      await post(`loans/${id}?command=disburse`, { ...fmt, actualDisbursementDate: l.disbursed, transactionAmount: l.principal, paymentTypeId: paymentType['Bank transfer'] });
      const { repaymentSchedule } = await get(`loans/${id}?associations=repaymentSchedule`);
      for (const p of repaymentSchedule.periods.filter((x) => x.period).slice(0, l.repayments)) {
        await post(`loans/${id}/transactions?command=repayment`, { ...fmt, transactionDate: iso(p.dueDate), transactionAmount: p.totalDueForPeriod, paymentTypeId: paymentType['Bank transfer'] });
      }
    }
  }

  await ensure('internet banking login', c.login.username, users, (x) => x.username === c.login.username, () => post('users', {
    username: c.login.username, firstname: c.firstname, lastname: c.lastname, ...(() => { const p = unusedPassword(); return { password: p, repeatPassword: p }; })(),
    email: `${c.login.username}@xmylo.test`, sendPasswordToEmail: false, officeId, roles: [ssRole.id], isSelfServiceUser: true, clients: [clientId]
  }));
}

// A pending applicant who is on the simulator's PEP list: the compliance officer's review queue.
const rc = demo.reviewCase;
console.log(`Applicant ${rc.firstname} ${rc.lastname} (pending review)`);
const rcId = await ensure('applicant', rc.externalId, (await get(`clients?externalId=${rc.externalId}`)).pageItems, (x) => x.externalId === rc.externalId, () => post('clients', {
  ...fmt, officeId, legalFormId: 1, firstname: rc.firstname, lastname: rc.lastname, externalId: rc.externalId, mobileNo: rc.mobileNo, dateOfBirth: rc.dateOfBirth,
  active: false, submittedOnDate: rc.submittedOnDate
}));
await ensureIdentifiers(rcId, rc);

// Fineract tells the compliance service about new customers, ID changes and officers' decisions straight away.
// The key in the URL works for this bank only (see tenantKey in apps/compliance/server/index.mjs).
console.log('Compliance webhook');
const hookKey = createHmac('sha256', hookMaster).update(`xmylo-tenant:${tenant}`).digest('hex').slice(0, 40); // hookPathKey: Fineract keeps at most 100 characters of the address
const hookConfig = {
  name: 'Web', isActive: true, displayName: 'Xmylo compliance',
  config: { 'Content Type': 'json', 'Payload URL': `http://compliance:8080/hooks/fineract/${tenant}/${hookKey}/` },
  events: HOOK_EVENTS.map(([entityName, actionName]) => ({ entityName, actionName }))
};
const existingHook = (await get('hooks')).find((h) => h.displayName === hookConfig.displayName);
if (existingHook) await put(`hooks/${existingHook.id}`, hookConfig);
else await post('hooks', hookConfig);
log('webhook', hookConfig.displayName, !existingHook);

// Saved beneficiaries are the customer's own records and Fineract only lets the customer add them; the
// seed cannot sign in as a customer (that needs their authenticator app), so it writes the row directly.
console.log('Beneficiaries');
for (const [owner, nickname, account, limit] of demo.beneficiaries) {
  const sql = `INSERT INTO m_selfservice_beneficiaries_tpt (app_user_id, name, office_id, client_id, account_id, account_type, transfer_limit, is_active)
SELECT u.id, :'nickname', c.office_id, c.id, s.id, 2, :'limit'::bigint, true
FROM m_appuser u JOIN m_savings_account s ON s.external_id = :'account' JOIN m_client c ON c.id = s.client_id
WHERE u.username = :'owner' AND NOT EXISTS (
  SELECT 1 FROM m_selfservice_beneficiaries_tpt b WHERE b.app_user_id = u.id AND b.is_active AND (b.account_id = s.id OR b.name = :'nickname'))
RETURNING id;`;
  const vars = { owner, nickname, account, limit: String(limit) };
  const out = execFileSync('docker', ['exec', '-i', dbContainer, 'psql', '-U', 'root', '-d', 'fineract_default', '-X', '-q', '-At', '-v', 'ON_ERROR_STOP=1',
    ...Object.entries(vars).flatMap(([k, v]) => ['-v', `${k}=${v}`])], { input: sql, encoding: 'utf8' });
  log('beneficiary', `${nickname} for ${owner}`, out.trim() !== '');
}

// --- sign-ins (Keycloak) ---------------------------------------------------------------------
// Keycloak user ids are the Fineract usernames: Fineract reads the token's subject as the username.
console.log('Sign-ins');
const fineractUsers = await get('users');
const adminRecord = fineractUsers.find((u) => u.username === bankAdmin[0]);
if (!adminRecord) throw new Error(`Fineract has no user called ${bankAdmin[0]}. ./scripts/xmylo.sh seed renames the default administrator first.`);
const people = [
  { username: bankAdmin[0], password: bankAdmin[1], firstName: adminRecord.firstname, lastName: adminRecord.lastname, email: adminRecord.email || `${bankAdmin[0]}@xmylo.test`, role: 'staff' },
  ...demo.staffUsers.map((u) => ({ username: u.username, password: u.password, firstName: u.firstname, lastName: u.lastname, email: `${u.username}@xmylo.test`, role: 'staff' })),
  ...demo.customers.map((c) => ({ username: c.login.username, password: c.login.password, firstName: c.firstname, lastName: c.lastname, email: c.email, role: 'customer' }))
];
// The compliance service's machine login. Its token's subject is the Fineract user xmylo-compliance.
const [svcClient] = await keycloakAdmin('GET', '/clients?clientId=xmylo-compliance');
if (!svcClient) {
  await keycloakAdmin('POST', '/partialImport', {
    ifResourceExists: 'SKIP',
    clients: [{
      clientId: 'xmylo-compliance', name: 'Xmylo compliance service', description: 'Machine login for the compliance service. Client credentials only.',
      enabled: true, protocol: 'openid-connect', publicClient: false, clientAuthenticatorType: 'client-secret', secret: complianceSecret,
      standardFlowEnabled: false, implicitFlowEnabled: false, directAccessGrantsEnabled: false, serviceAccountsEnabled: true, fullScopeAllowed: false,
      attributes: { 'access.token.lifespan': '600' }, defaultClientScopes: ['basic'], optionalClientScopes: [],
      protocolMappers: [{ name: 'fineract audience', protocol: 'openid-connect', protocolMapper: 'oidc-audience-mapper',
        config: { 'included.custom.audience': 'fineract', 'access.token.claim': 'true', 'id.token.claim': 'false', 'introspection.token.claim': 'true' } }]
    }],
    users: [{ id: svc.username, username: `service-account-${svc.username}`, enabled: true, serviceAccountClientId: 'xmylo-compliance' }]
  });
} else if (svcClient.secret !== complianceSecret) {
  await keycloakAdmin('PUT', `/clients/${svcClient.id}`, { ...svcClient, secret: complianceSecret });
}
log('service sign-in', 'xmylo-compliance (Keycloak client)', !svcClient);

// The integration hub's machine login. Its token's subject is the Fineract user xmylo-hub; it may also
// create customers' sign-ins in Keycloak (users only: no realm, client or role administration).
const [hubClient] = await keycloakAdmin('GET', '/clients?clientId=xmylo-hub');
if (!hubClient) {
  await keycloakAdmin('POST', '/partialImport', {
    ifResourceExists: 'SKIP',
    clients: [{
      clientId: 'xmylo-hub', name: 'Xmylo integration hub', description: 'Machine login for the integration hub. Client credentials only.',
      enabled: true, protocol: 'openid-connect', publicClient: false, clientAuthenticatorType: 'client-secret', secret: hubSecret,
      standardFlowEnabled: false, implicitFlowEnabled: false, directAccessGrantsEnabled: false, serviceAccountsEnabled: true,
      fullScopeAllowed: true, // the token must carry the service account's realm-management roles for the admin API
      attributes: { 'access.token.lifespan': '600' }, defaultClientScopes: ['basic', 'roles'], optionalClientScopes: [],
      protocolMappers: [{ name: 'fineract audience', protocol: 'openid-connect', protocolMapper: 'oidc-audience-mapper',
        config: { 'included.custom.audience': 'fineract', 'access.token.claim': 'true', 'id.token.claim': 'false', 'introspection.token.claim': 'true' } }]
    }],
    users: [{ id: hub.username, username: `service-account-${hub.username}`, enabled: true, serviceAccountClientId: 'xmylo-hub',
      clientRoles: { 'realm-management': ['manage-users', 'view-users', 'query-users'] } }]
  });
} else if (hubClient.secret !== hubSecret) {
  await keycloakAdmin('PUT', `/clients/${hubClient.id}`, { ...hubClient, secret: hubSecret });
}
log('service sign-in', 'xmylo-hub (Keycloak client)', !hubClient);

// The console's tokens carry the "staff" role, which the compliance and payment screens insist on. New installs get this
// from the realm file; an installation made before it is brought up to date here.
const consoleClient = (await keycloakAdmin('GET', '/clients?clientId=xmylo-staff-console'))[0];
if (consoleClient && !(consoleClient.protocolMappers ?? []).some((m) => m.name === 'staff role')) {
  const realmFile = JSON.parse(readFileSync(new URL('../../infrastructure/keycloak/realm/xmylo-realm.json', import.meta.url), 'utf8'));
  const mapper = realmFile.clients.find((c) => c.clientId === 'xmylo-staff-console').protocolMappers.find((m) => m.name === 'staff role');
  await keycloakAdmin('POST', `/clients/${consoleClient.id}/scope-mappings/realm`, [await keycloakAdmin('GET', '/roles/staff')]);
  await keycloakAdmin('POST', `/clients/${consoleClient.id}/protocol-mappers/models`, mapper);
  log('staff role in console tokens', 'xmylo-staff-console', true);
}

const existing = new Set((await keycloakAdmin('GET', '/users?briefRepresentation=true&max=1000')).map((u) => u.username));
const fresh = people.filter((p) => !existing.has(p.username));
if (fresh.length) {
  await keycloakAdmin('POST', '/partialImport', {
    ifResourceExists: 'SKIP',
    users: fresh.map((p) => ({
      id: p.username, username: p.username, enabled: true, firstName: p.firstName, lastName: p.lastName, email: p.email, emailVerified: true,
      realmRoles: [p.role], credentials: [hashedPassword(p.password)]
    }))
  });
}
for (const p of people) log(p.role === 'staff' ? 'staff sign-in' : 'customer sign-in', p.username, !existing.has(p.username));

console.log('\nDone. Run ./scripts/xmylo.sh logins to see the sign-ins. Each person sets up an authenticator app the first time they sign in.');
