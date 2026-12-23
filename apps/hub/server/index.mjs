// Xmylo integration hub: account opening with BVN / NIN, KYC tier upgrades, children's, joint and corporate
// accounts, interbank transfers (NIBSS NIP, Paystack, Flutterwave, Korapay, Interswitch) and bill payments
// (airtime, data, electricity, cable TV). Internal: internet banking and the staff console call it; payment
// providers reach only /hooks.
//
// Every bank (Fineract tenant) is kept apart, as in the compliance service: its own database file, its own
// Fineract calls and its own keys, derived from the hub's master keys with tenantKey(master, tenant).
//
//   GET  /healthz
//   POST /hooks/:tenant/:rail                 a payment provider's notification (signature checked per provider)
//   POST /nip/:tenant/inward                  an incoming NIP credit from the bank's NIP connector (Bearer: NIP key)
//   *    /staff/...                           the staff console (staff.mjs; Bearer: the staff member's own token): BVN / NIN
//                                             lookup, compliance, payments, settlement reconciliation, credit decisions
//   (X-Xmylo-Tenant and Authorization: Bearer <that bank's hub key> on /internal/*: internet banking)
//   POST /internal/onboarding/start | resend | verify | face | phone | complete
//   GET  /internal/customers/:id/kyc           POST the same to add BVN, NIN, ID, address, proof of address
//   POST /internal/customers/:id/minors/lookup  POST /internal/customers/:id/minors
//   GET  /internal/customers/:id/managed       accounts they operate, instructions, invitations
//   GET  /internal/customers/:id/restricted    their own accounts that need other signatories
//   POST /internal/customers/:id/joint         POST /internal/customers/:id/joint/:invitation
//   POST /internal/customers/:id/corporate
//   POST /internal/customers/:id/instructions  POST /internal/customers/:id/instructions/:id/(approve|reject)
//   GET  /internal/banks   POST /internal/name-enquiry   GET /internal/fees
//   POST /internal/customers/:id/transfers     GET /internal/customers/:id/payments[/:reference]
//   GET  /internal/bills/categories | billers | items     POST /internal/bills/validate
//   POST /internal/customers/:id/bills
//   POST /internal/customers/:id/credit        credit check and decision; .../credit/attach ties it to the loan
import http from 'node:http';
import { mkdirSync } from 'node:fs';
import path from 'node:path';
import { pathToFileURL } from 'node:url';
import { createHash, createHmac, timingSafeEqual } from 'node:crypto';
import { clientCredentials, createCore, CoreError, CoreUnavailable } from '../../compliance/server/core.mjs';
import { createBrevoMailer, createLogMailer, createSmtpMailer } from '../../customer-web/server/mail.mjs';
import { ClientError } from './errors.mjs';
import { openStore } from './store.mjs';
import { createLedger } from './ledger.mjs';
import { createComplianceClient } from './compliance-client.mjs';
import { createKeycloakAdmin, createTokenVerifier } from './identity.mjs';
import { createNotifier } from './notify.mjs';
import { createOnboarding } from './onboarding.mjs';
import { createMandates } from './mandates.mjs';
import { createPayments } from './payments.mjs';
import { createRouter } from './payments/router.mjs';
import { createSimulatorRail, createNip, createPaystack, createFlutterwave, createKorapay, createInterswitch, createEasyPay } from './payments/rails.mjs';
import { createBillsRouter } from './payments/bills-router.mjs';
import { createBillSimulator, createInterswitchBills, createFlutterwaveBills } from './payments/bills.mjs';
import { DEFAULT_FEES } from './payments/fees.mjs';
import { createBureauSimulator, createBureaus, createCreditChek, createDojahBureau } from './credit-bureau.mjs';
import { createOrigination } from './origination.mjs';
import { createReports } from './reports.mjs';
import { createAlerts } from './alerts.mjs';
import { MAX_STAFF_BODY, createStaffAccess, staffRequest } from './staff.mjs';
import { FEE_CHARGE, PAYMENT_TYPES, PRODUCTS } from './schema.mjs';

const MAX_BODY = 64 * 1024;
const MAX_UPLOAD_BODY = 9 * 1024 * 1024; // two 3 MB files, base64
const TENANT = /^[a-z][a-z0-9_-]{0,31}$/;

export const tenantKey = (master, tenant) => createHmac('sha256', master).update(`xmylo-tenant:${tenant}`).digest('hex');

export function loadConfig(env = process.env) {
  const need = (name) => {
    if (!env[name]) throw new Error(`${name} is not set.`);
    return env[name];
  };
  const bool = (v) => /^(1|true|yes)$/i.test(String(v ?? ''));
  const tenants = String(env.XMYLO_TENANTS ?? 'default').split(',').map((t) => t.trim()).filter(Boolean);
  for (const t of tenants) if (!TENANT.test(t)) throw new Error(`XMYLO_TENANTS: "${t}" is not a valid tenant identifier.`);
  let fees = DEFAULT_FEES;
  if (env.XMYLO_FEES) {
    try {
      fees = { ...DEFAULT_FEES, ...JSON.parse(env.XMYLO_FEES) };
    } catch {
      throw new Error('XMYLO_FEES is not valid JSON.');
    }
  }
  let creditPolicy = {};
  if (env.XMYLO_CREDIT_POLICY) {
    try {
      creditPolicy = JSON.parse(env.XMYLO_CREDIT_POLICY);
    } catch {
      throw new Error('XMYLO_CREDIT_POLICY is not valid JSON.');
    }
  }
  const hasBureau = { creditchek: !!env.CREDITCHEK_SECRET_KEY, dojah: !!(env.DOJAH_APP_ID && env.DOJAH_SECRET_KEY), simulator: true };
  let bureaus = String(env.XMYLO_CREDIT_PROVIDER || 'auto').toLowerCase().split(',').map((x) => x.trim()).filter(Boolean);
  if (bureaus.join() === 'auto') bureaus = ['creditchek', 'dojah'].filter((b) => hasBureau[b]);
  if (!bureaus.length) bureaus = ['simulator'];
  for (const b of bureaus) {
    if (!(b in hasBureau)) throw new Error(`XMYLO_CREDIT_PROVIDER: "${b}" is not one of auto, creditchek, dojah, simulator.`);
    if (!hasBureau[b]) throw new Error(`XMYLO_CREDIT_PROVIDER names ${b}, but its keys are not set.`);
  }
  // The compliance service's key for each bank: XMYLO_HUB_COMPLIANCE_KEYS="tenant=key,..." or, for one bank,
  // XMYLO_HUB_COMPLIANCE_KEY. ./scripts/xmylo.sh derives it from the compliance master key.
  const complianceKeys = Object.fromEntries(
    String(env.XMYLO_HUB_COMPLIANCE_KEYS ?? '').split(',').map((p) => p.trim().split('=')).filter((p) => p.length === 2 && p[1])
  );
  if (!Object.keys(complianceKeys).length && env.XMYLO_HUB_COMPLIANCE_KEY) complianceKeys[tenants[0]] = env.XMYLO_HUB_COMPLIANCE_KEY;
  for (const t of tenants) if (!complianceKeys[t]) throw new Error(`No compliance key for bank "${t}": set XMYLO_HUB_COMPLIANCE_KEY(S).`);
  const identityBase = (env.XMYLO_OIDC_INTERNAL_URL ?? 'http://keycloak:8080/realms/xmylo').replace(/\/$/, '');
  return {
    port: Number(env.PORT ?? 8080),
    host: env.HOST ?? '0.0.0.0',
    tenants,
    fineract: { baseUrl: env.FINERACT_UPSTREAM ?? 'https://fineract:8443', allowSelfSigned: bool(env.FINERACT_ALLOW_SELF_SIGNED) },
    login: { tokenUrl: `${identityBase}/protocol/openid-connect/token`, clientId: env.XMYLO_HUB_CLIENT_ID ?? 'xmylo-hub', clientSecret: need('XMYLO_HUB_CLIENT_SECRET') },
    keycloak: { baseUrl: identityBase.replace(/\/realms\/[^/]+$/, ''), realm: identityBase.split('/').pop() },
    staffTokens: { issuer: env.XMYLO_OIDC_ISSUER ?? 'http://localhost:4203/realms/xmylo', jwksUrl: `${identityBase}/protocol/openid-connect/certs`, clients: ['xmylo-staff-console'], role: 'staff' },
    apiKey: need('XMYLO_HUB_API_KEY'),
    hookKey: need('XMYLO_HUB_HOOK_KEY'),
    dataKey: need('XMYLO_HUB_DATA_KEY'),
    dataDir: env.XMYLO_DATA_DIR ?? '/data',
    compliance: { url: env.XMYLO_COMPLIANCE_URL ?? 'http://compliance:8080', keys: complianceKeys },
    bank: {
      name: env.XMYLO_BANK_NAME ?? 'Xmylo MFB',
      code: env.XMYLO_BANK_CODE ?? 'own', // the bank's NIBSS institution code once it has one
      publicUrl: env.XMYLO_PUBLIC_URL ?? 'http://localhost:4200',
      officeExternalId: env.XMYLO_OFFICE_EXTERNAL_ID ?? 'XMY-HO'
    },
    reportDomains: String(env.XMYLO_REPORT_EMAIL_DOMAINS || '').toLowerCase().split(/[\s,]+/).filter(Boolean),
    transactionAlerts: !/^(0|false|no|off)$/i.test(env.XMYLO_TRANSACTION_ALERTS || 'true'),
    mail: {
      brevoKey: env.BREVO_API_KEY || '',
      delivery: env.XMYLO_MAIL_DELIVERY || 'smtp',
      host: env.XMYLO_SMTP_HOST || '', port: Number(env.XMYLO_SMTP_PORT || 587), security: env.XMYLO_SMTP_SECURITY || 'starttls',
      user: env.XMYLO_SMTP_USER || '', password: env.XMYLO_SMTP_PASSWORD || '', from: env.XMYLO_MAIL_FROM || 'Xmylo <no-reply@xmylo.test>'
    },
    sms: { provider: (env.XMYLO_SMS_PROVIDER || 'mailbox').toLowerCase(), apiKey: env.TERMII_API_KEY || '', senderId: env.TERMII_SENDER_ID || '', baseUrl: env.TERMII_BASE_URL || undefined },
    rails: String(env.XMYLO_TRANSFER_RAILS || 'simulator').split(',').map((r) => r.trim().toLowerCase()).filter(Boolean),
    billsProvider: (env.XMYLO_BILLS_PROVIDER || 'simulator').toLowerCase(),
    providers: {
      nip: { url: env.XMYLO_NIP_URL || '', apiKey: env.XMYLO_NIP_API_KEY || '', institutionCode: env.XMYLO_NIP_INSTITUTION_CODE || '' },
      paystack: { secretKey: env.PAYSTACK_SECRET_KEY || '' },
      flutterwave: { secretKey: env.FLUTTERWAVE_SECRET_KEY || '', secretHash: env.FLUTTERWAVE_SECRET_HASH || '' },
      korapay: { secretKey: env.KORAPAY_SECRET_KEY || '', payoutEmail: env.KORAPAY_PAYOUT_EMAIL || '' },
      easypay: {
        baseUrl: env.EASYPAY_BASE_URL || '', tokenUrl: env.EASYPAY_TOKEN_URL || '', clientId: env.EASYPAY_CLIENT_ID || '', clientSecret: env.EASYPAY_CLIENT_SECRET || '',
        institutionCode: env.EASYPAY_INSTITUTION_CODE || '', billerId: env.EASYPAY_BILLER_ID || '', mandateReference: env.EASYPAY_MANDATE_REFERENCE || '',
        debitAccount: env.EASYPAY_DEBIT_ACCOUNT || '', debitAccountName: env.EASYPAY_DEBIT_ACCOUNT_NAME || ''
      },
      interswitch: {
        clientId: env.INTERSWITCH_CLIENT_ID || '', secret: env.INTERSWITCH_SECRET || '', terminalId: env.INTERSWITCH_TERMINAL_ID || '',
        ...(env.INTERSWITCH_BASE_URL ? { baseUrl: env.INTERSWITCH_BASE_URL } : {}), ...(env.INTERSWITCH_PASSPORT_URL ? { passportUrl: env.INTERSWITCH_PASSPORT_URL } : {})
      }
    },
    bureaus,
    creditchek: { secretKey: env.CREDITCHEK_SECRET_KEY || '', ...(env.CREDITCHEK_BASE_URL ? { baseUrl: env.CREDITCHEK_BASE_URL } : {}) },
    dojah: { appId: env.DOJAH_APP_ID || '', secretKey: env.DOJAH_SECRET_KEY || '', ...(env.DOJAH_BASE_URL ? { baseUrl: env.DOJAH_BASE_URL } : {}) },
    creditPolicy,
    requireLive: bool(env.XMYLO_REQUIRE_LIVE_PROVIDERS),
    fees,
    tickSeconds: Math.max(5, Number(env.XMYLO_HUB_TICK_SECONDS ?? 15))
  };
}

/** The transfer rails in the configured order. A rail with missing keys is a start-up error, not a silent skip. */
export function buildRails(config) {
  const p = config.providers;
  return config.rails.map((name) => {
    switch (name) {
      case 'simulator': return createSimulatorRail();
      case 'nip': return createNip(p.nip);
      case 'easypay': return createEasyPay(p.easypay);
      case 'paystack': return createPaystack(p.paystack);
      case 'flutterwave': return createFlutterwave(p.flutterwave);
      case 'korapay':
        if (!p.korapay.payoutEmail) throw new Error('KORAPAY_PAYOUT_EMAIL (the bank operations address Korapay asks for on each payout) is not set.');
        return createKorapay(p.korapay);
      case 'interswitch': return createInterswitch(p.interswitch);
      default: throw new Error(`XMYLO_TRANSFER_RAILS: unknown rail "${name}" (simulator, nip, easypay, paystack, flutterwave, korapay, interswitch).`);
    }
  });
}

export function buildBills(config, log) {
  const p = config.providers;
  const make = { simulator: () => createBillSimulator(), interswitch: () => createInterswitchBills(p.interswitch), flutterwave: () => createFlutterwaveBills(p.flutterwave) };
  const providers = config.billsProvider.split(',').map((n) => n.trim()).filter(Boolean).map((name) => {
    if (!Object.hasOwn(make, name)) throw new Error('XMYLO_BILLS_PROVIDER must list simulator, interswitch or flutterwave, in order of preference.');
    return make[name]();
  });
  return createBillsRouter({ providers, log });
}

export function buildBureaus(config, log) {
  const make = { creditchek: () => createCreditChek(config.creditchek), dojah: () => createDojahBureau(config.dojah), simulator: createBureauSimulator };
  return createBureaus(config.bureaus.map((b) => make[b]()), log);
}

const sameSecret = (given, expected) => timingSafeEqual(createHash('sha256').update(String(given ?? '')).digest(), createHash('sha256').update(expected).digest());

async function readBody(req, limit) {
  let size = 0;
  const chunks = [];
  for await (const chunk of req) {
    size += chunk.length;
    if (size > limit) throw new ClientError(413, 'Request too large.');
    chunks.push(chunk);
  }
  return Buffer.concat(chunks);
}
async function readJson(req, limit = MAX_BODY) {
  if (!/^application\/json\b/i.test(req.headers['content-type'] ?? '')) throw new ClientError(415, 'Send JSON.');
  const raw = await readBody(req, limit);
  try {
    return raw.length ? JSON.parse(raw.toString('utf8')) : {};
  } catch {
    throw new ClientError(400, 'Request body is not valid JSON.');
  }
}

const id = (v, name = 'id') => {
  const n = Number(v);
  if (!Number.isSafeInteger(n) || n <= 0) throw new ClientError(400, `${name} must be a positive whole number.`);
  return n;
};
const text = (v, max = 100) => (typeof v === 'string' ? v.slice(0, max) : null);

/**
 * @param {{ banks: Map<string, ReturnType<typeof makeBank>>, apiKey: string, hookKey: string, verifyStaff: (auth: string) => Promise<object>, staffAccess: ReturnType<typeof createStaffAccess>, log?: (l: string) => void }} deps
 */
export function createHandler({ banks, apiKey, hookKey, verifyStaff, staffAccess, log = console.log }) {
  const keys = new Map([...banks.keys()].map((t) => [t, { api: tenantKey(apiKey, t), nip: tenantKey(hookKey, `${t}:nip`) }]));
  const routes = [];
  const route = (method, pattern, handler, { upload = false } = {}) => {
    const names = [];
    routes.push({ method, names, handler, upload, regex: new RegExp(`^${pattern.replace(/:([a-z]+)/g, (_, k) => (names.push(k), '([^/]+)'))}$`) });
  };
  const actor = (b) => text(b?.actor);

  // ---- account opening (no customer yet)
  route('POST', '/internal/onboarding/start', ({ bank, body }) => bank.onboarding.start({ bvn: body?.bvn, nin: body?.nin, ip: text(body?.ip, 60) }));
  route('POST', '/internal/onboarding/resend', ({ bank, body }) => bank.onboarding.resend({ applicationId: body?.applicationId }));
  route('POST', '/internal/onboarding/verify', ({ bank, body }) => bank.onboarding.verify({ applicationId: body?.applicationId, code: body?.code }));
  route('POST', '/internal/onboarding/face', ({ bank, body }) => bank.onboarding.face({ applicationId: body?.applicationId, image: body?.image }), { upload: true });
  route('POST', '/internal/onboarding/phone', ({ bank, body }) => bank.onboarding.changePhone({ applicationId: body?.applicationId, phone: body?.phone, code: body?.code }));
  route('POST', '/internal/onboarding/complete', ({ bank, body }) =>
    bank.onboarding.complete({ applicationId: body?.applicationId, email: body?.email, username: body?.username, password: body?.password, consent: body?.consent, address: body?.address ?? null })
  );

  // ---- KYC
  route('GET', '/internal/customers/:id/kyc', ({ bank, params }) => bank.onboarding.kyc(id(params.id)));
  route('POST', '/internal/customers/:id/kyc', ({ bank, params, body }) => bank.onboarding.submitKyc(id(params.id), body, actor(body)), { upload: true });

  // ---- children's, joint and corporate accounts
  route('POST', '/internal/customers/:id/minors/lookup', ({ bank, params, body }) => bank.onboarding.minorLookup({ guardianId: id(params.id), nin: body?.nin, actor: actor(body) }));
  route('POST', '/internal/customers/:id/minors', ({ bank, params, body }) =>
    bank.onboarding.openMinor({ guardianId: id(params.id), nin: body?.nin, relationship: body?.relationship, consent: body?.consent, actor: actor(body) }, bank.mandates)
  );
  route('GET', '/internal/customers/:id/managed', ({ bank, params }) => bank.mandates.managed(id(params.id)));
  route('GET', '/internal/customers/:id/restricted', ({ bank, params }) => ({ accountIds: bank.mandates.restrictedOwnAccounts(id(params.id)) }));
  route('POST', '/internal/customers/:id/joint', ({ bank, params, body }) =>
    bank.mandates.inviteJoint({ clientId: id(params.id), accountNo: text(body?.accountNo, 20), lastName: text(body?.lastName, 60), rule: body?.rule, actor: actor(body) })
  );
  route('POST', '/internal/customers/:id/joint/:invitation', ({ bank, params, body }) =>
    bank.mandates.answerJoint({ clientId: id(params.id), invitationId: params.invitation, accept: body?.accept === true, actor: actor(body) })
  );
  route('POST', '/internal/customers/:id/corporate', ({ bank, params, body }) =>
    bank.mandates.applyCorporate({ clientId: id(params.id), company: body?.company, signatories: body?.signatories, rule: body?.rule, actor: actor(body) })
  );
  route('POST', '/internal/customers/:id/instructions', ({ bank, params, body }) =>
    bank.mandates.instruct({ clientId: id(params.id), accountId: id(body?.accountId, 'accountId'), requestId: body?.requestId, to: body?.to, amount: body?.amount, narration: body?.narration, livenessId: text(body?.livenessId, 40), actor: actor(body) })
  );
  route('POST', '/internal/customers/:id/instructions/:instruction/approve', ({ bank, params, body }) => bank.mandates.approve({ clientId: id(params.id), instructionId: params.instruction, livenessId: text(body?.livenessId, 40), actor: actor(body) }));
  route('POST', '/internal/customers/:id/instructions/:instruction/reject', ({ bank, params, body }) => bank.mandates.reject({ clientId: id(params.id), instructionId: params.instruction, actor: actor(body) }));

  // ---- transfers to other banks
  route('GET', '/internal/banks', async ({ bank }) => ({ banks: await bank.payments.banks(), rails: bank.router.rails() }));
  route('POST', '/internal/name-enquiry', ({ bank, body }) => bank.payments.nameEnquiry({ bankCode: text(body?.bankCode, 12), accountNumber: text(body?.accountNumber, 12) }));
  route('GET', '/internal/fees', ({ bank, query }) => bank.payments.fees(query.get('kind') === 'bill' ? 'bill' : 'transfer', Number(query.get('amount') ?? 0)));
  route('POST', '/internal/customers/:id/transfers', async ({ bank, params, body }) => {
    const clientId = id(params.id);
    const accountId = id(body?.fromAccountId, 'fromAccountId');
    if (bank.mandates.restrictedOwnAccounts(clientId).includes(accountId)) {
      throw new ClientError(409, 'Payments from this joint account need the other signatory. Use "Accounts you manage".', { code: 'NEEDS_SIGNATORIES' });
    }
    return bank.payments.transfer({
      requestId: body?.requestId, clientId, accountId, bankCode: text(body?.bankCode, 12), accountNumber: text(body?.accountNumber, 12),
      amount: body?.amount, narration: text(body?.narration), livenessId: text(body?.livenessId, 40), activatedAt: Number(body?.activatedAt) || null, actor: actor(body)
    });
  });
  route('GET', '/internal/customers/:id/payments', ({ bank, params }) => ({ payments: bank.payments.history(id(params.id)) }));
  route('GET', '/internal/customers/:id/payments/:reference', ({ bank, params }) => {
    const p = bank.payments.get(params.reference);
    if (!p || bank.store.payment(params.reference)?.clientId !== id(params.id)) throw new ClientError(404, 'No such payment.');
    return p;
  });

  // ---- bills
  route('GET', '/internal/bills/categories', async ({ bank }) => ({ categories: await bank.payments.categories(), provider: { name: bank.bills.name, label: bank.bills.label, mode: bank.bills.mode } }));
  route('GET', '/internal/bills/billers', ({ bank, query }) => bank.payments.billCatalog(text(query.get('category'), 20)));
  route('GET', '/internal/bills/items', ({ bank, query }) => bank.payments.billCatalog(null, text(query.get('billerId'), 60)));
  route('POST', '/internal/bills/validate', async ({ bank, body }) => {
    const r = await bank.payments.validateBill({ category: text(body?.category, 20), billerId: text(body?.billerId, 60), itemId: text(body?.itemId, 60), customerId: text(body?.customerId, 30) });
    return { customerId: r.customerId, customerName: r.customerName, biller: r.biller.name };
  });
  route('POST', '/internal/customers/:id/bills', ({ bank, params, body }) =>
    bank.payments.payBill({
      requestId: body?.requestId, clientId: id(params.id), accountId: id(body?.fromAccountId, 'fromAccountId'), category: text(body?.category, 20), billerId: text(body?.billerId, 60),
      itemId: text(body?.itemId, 60), customerId: text(body?.customerId, 30), amount: body?.amount, phone: text(body?.phone, 15), livenessId: text(body?.livenessId, 40), activatedAt: Number(body?.activatedAt) || null, actor: actor(body)
    })
  );

  // ---- loans: the customer sees the decision and what to do about it, not the scorecard
  route('POST', '/internal/customers/:id/credit', async ({ bank, params, body }) => {
    const r = await bank.origination.assess({ clientId: id(params.id), principal: body?.principal, months: body?.months, instalment: body?.instalment, monthlyIncome: body?.monthlyIncome, consent: body?.consent, actor: actor(body) });
    return { id: r.id, decision: r.decision, reasons: r.reasons, bureau: r.bureau };
  });
  route('POST', '/internal/customers/:id/credit/attach', ({ bank, params, body }) => bank.origination.attach({ decisionId: text(body?.decisionId, 40), loanId: id(body?.loanId, 'loanId'), clientId: id(params.id) }));

  return async (req, res) => {
    const send = (status, data) => {
      res.writeHead(status, { 'Content-Type': 'application/json; charset=utf-8', 'Cache-Control': 'no-store', 'X-Content-Type-Options': 'nosniff' });
      res.end(JSON.stringify(data));
    };
    const url = new URL(req.url ?? '/', 'http://hub');
    try {
      if (url.pathname === '/healthz' && req.method === 'GET') {
        return send(200, { ok: true, banks: Object.fromEntries([...banks].map(([t, b]) => [t, { rails: b.router.rails(), bills: b.bills.name, lastError: b.lastError }])) });
      }

      let m = /^\/hooks\/([^/]+)\/([a-z]+)\/?$/.exec(url.pathname);
      if (m) {
        if (req.method !== 'POST') throw new ClientError(405, 'Method not allowed.');
        const bank = banks.get(decodeURIComponent(m[1]));
        if (!bank) throw new ClientError(404, 'Unknown provider.');
        const raw = await readBody(req, MAX_BODY);
        return send(200, await bank.payments.webhook(m[2], raw, req.headers));
      }

      m = /^\/nip\/([^/]+)\/inward$/.exec(url.pathname);
      if (m) {
        const tenant = decodeURIComponent(m[1]);
        const bank = banks.get(tenant);
        const auth = String(req.headers.authorization ?? '');
        if (!bank || !auth.startsWith('Bearer ') || !sameSecret(auth.slice(7), keys.get(tenant).nip)) throw new ClientError(401, 'Unauthorised.');
        const b = await readJson(req);
        if (!/^\d{30}$/.test(String(b?.SessionID ?? ''))) throw new ClientError(400, 'SessionID must be 30 digits.');
        const amount = Number(b?.Amount);
        if (!(amount > 0 && amount < 1e10)) throw new ClientError(400, 'Amount is not valid.');
        try {
          const r = await bank.payments.inward({ sessionId: b.SessionID, accountNo: String(b.BeneficiaryAccountNumber ?? ''), amount, senderName: text(b.OriginatorAccountName), senderBank: text(b.SourceInstitutionCode, 12), narration: text(b.Narration) });
          return send(200, { SessionID: b.SessionID, ResponseCode: r.code ?? (r.status === 'successful' ? '00' : '96'), message: r.message ?? null });
        } catch (error) {
          if (error instanceof ClientError) return send(200, { SessionID: b.SessionID, ResponseCode: error.code === '07' ? '07' : '96', message: error.message });
          throw error;
        }
      }

      if (url.pathname.startsWith('/staff/')) {
        const claims = await verifyStaff(req.headers.authorization);
        const tenant = String(req.headers['fineract-platform-tenantid'] ?? [...banks.keys()][0]);
        const bank = banks.get(tenant);
        if (!bank) throw new ClientError(404, 'Unknown bank.');
        const who = text(claims.preferred_username ?? claims.sub);
        if (!['GET', 'POST'].includes(req.method)) throw new ClientError(405, 'Method not allowed.');
        const access = await staffAccess(tenant, req.headers.authorization);
        const body = req.method === 'POST' ? await readJson(req, MAX_STAFF_BODY) : null;
        return send(200, await staffRequest({ bank, method: req.method, path: url.pathname.slice('/staff/'.length), query: url.searchParams, body, who, access }));
      }

      if (!url.pathname.startsWith('/internal/')) throw new ClientError(404, 'Not found.');
      const tenant = String(req.headers['x-xmylo-tenant'] ?? '');
      const bank = banks.get(tenant);
      const auth = String(req.headers.authorization ?? '');
      if (!bank || !auth.startsWith('Bearer ') || !sameSecret(auth.slice(7), keys.get(tenant).api)) throw new ClientError(401, 'Unauthorised.');
      for (const r of routes) {
        const hit = r.regex.exec(url.pathname);
        if (!hit || r.method !== req.method) continue;
        const params = Object.fromEntries(r.names.map((k, i) => [k, decodeURIComponent(hit[i + 1])]));
        const body = req.method === 'POST' ? await readJson(req, r.upload ? MAX_UPLOAD_BODY : MAX_BODY) : null;
        return send(200, await r.handler({ bank, params, body, query: url.searchParams, req }));
      }
      throw new ClientError(404, 'Not found.');
    } catch (error) {
      if (error instanceof ClientError) return send(error.status, { error: error.message, code: error.code, field: error.field, ...error.extra });
      const unavailable = error instanceof CoreUnavailable;
      log(`${req.method} ${url.pathname} failed: ${error instanceof CoreError ? error.message : error.stack ?? error.message}`);
      return send(503, { error: unavailable ? 'The core banking system is not answering. Please try again shortly.' : 'This could not be finished. Please try again shortly.', code: 'HUB_ERROR' });
    }
  };
}

/** Everything the hub does for one bank. */
export function makeBank({ tenant, config, token, kcToken, mailer, rails, bills, bureaus, log }) {
  const store = openStore({ file: path.join(config.dataDir, `hub-${tenant}.db`), dataKey: tenantKey(config.dataKey, tenant) });
  const core = createCore({ ...config.fineract, tenant, token });
  const compliance = createComplianceClient({ url: config.compliance.url, tenant, key: config.compliance.keys[tenant] });
  const keycloak = createKeycloakAdmin({ ...config.keycloak, token: kcToken });
  const notify = createNotifier({ mailer, sms: { ...config.sms, domain: 'sms.xmylo.test' }, log });
  const ledger = createLedger({ core, names: { outward: PAYMENT_TYPES[0].name, inward: PAYMENT_TYPES[1].name, bills: PAYMENT_TYPES[2].name, fee: FEE_CHARGE.name } });
  const router = createRouter({ rails, log });
  const ownBank = { code: config.bank.code, name: config.bank.name };
  const payments = createPayments({ ledger, compliance, router, bills, store, ownBank, fees: config.fees, log });
  const settings = { bankName: config.bank.name, publicUrl: config.bank.publicUrl, officeExternalId: config.bank.officeExternalId, ownBankCode: config.bank.code, products: { adult: PRODUCTS.adult, minor: PRODUCTS.minor.name, current: PRODUCTS.current.name } };
  const onboarding = createOnboarding({ core, compliance, keycloak, notify, store, ledger, settings, log });
  const mandates = createMandates({ core, ledger, payments, compliance, notify, store, onboarding, settings, log });
  const origination = createOrigination({ core, compliance, bureaus, store, policy: config.creditPolicy, log });
  const reports = createReports({ core, store, mailer, bankName: config.bank.name, domains: config.reportDomains, log });
  const alerts = createAlerts({ core, store, notify, bankName: config.bank.name, enabled: config.transactionAlerts, log });
  return { tenant, reports, alerts, origination, store, core, compliance, router, bills, payments, onboarding, mandates, lastError: null };
}

async function main() {
  const config = loadConfig();
  const log = (line) => console.log(`${new Date().toISOString()} ${line}`);
  mkdirSync(config.dataDir, { recursive: true });
  const rails = buildRails(config);
  const bills = buildBills(config, log);
  for (const r of rails) log(`transfer rail: ${r.label} (${r.mode})`);
  log(`bills: ${bills.label} (${bills.mode})`);
  if (rails.some((r) => r.mode === 'simulator') || bills.mode === 'simulator') log('WARNING: the payment SIMULATOR is on: no money leaves the bank. Set XMYLO_TRANSFER_RAILS and XMYLO_BILLS_PROVIDER with provider keys for real payments.');
  const bureaus = buildBureaus(config, log);
  log(`credit bureaus: ${bureaus.names.join(', then ')}${bureaus.mode === 'simulator' ? '  WARNING: the SIMULATOR answers with fictional credit reports' : ''}`);
  if (config.requireLive && (bureaus.names.includes('Simulator') || bills.mode === 'simulator' || rails.some((r) => r.mode === 'simulator'))) throw new Error('XMYLO_REQUIRE_LIVE_PROVIDERS is on, but a simulator is still set for transfers, bills or credit reports.');
  const mailer = config.mail.delivery === 'log' ? createLogMailer(log) : config.mail.delivery === 'brevo' ? createBrevoMailer({ apiKey: config.mail.brevoKey, from: config.mail.from }) : createSmtpMailer(config.mail);
  log(`email: ${mailer.label}`);
  const token = clientCredentials(config.login);
  const banks = new Map(config.tenants.map((tenant) => [tenant, makeBank({ tenant, config, token, kcToken: token, mailer, rails, bills, bureaus, log: (l) => log(`[${tenant}] ${l}`) })]));
  const verifyStaff = createTokenVerifier(config.staffTokens);

  const server = http.createServer(createHandler({ banks, apiKey: config.apiKey, hookKey: config.hookKey, verifyStaff, staffAccess: createStaffAccess({ fineract: config.fineract }), log }));
  server.requestTimeout = 120_000;
  server.headersTimeout = 15_000;
  server.listen(config.port, config.host, () => log(`hub listening on ${config.host}:${config.port} for ${config.tenants.join(', ')}`));

  // Background work: pending transfers (status queries), applications compliance has since cleared,
  // corporate accounts the bank has activated, and expired instructions.
  const tick = async () => {
    for (const [tenant, bank] of banks) {
      try {
        const checked = await bank.payments.checkDue();
        const opened = await bank.onboarding.resumeWaiting(bank.mandates);
        const corporate = await bank.mandates.resumeCorporate();
        bank.mandates.expire();
        if (checked || opened || corporate) log(`[${tenant}] checked ${checked} payment(s), opened ${opened} account(s), ${corporate} corporate`);
        if (bank.lastError) log(`[${tenant}] background work ok again`);
        bank.lastError = null;
      } catch (error) {
        if (error.message !== bank.lastError) log(`[${tenant}] background work failed: ${error.message}`);
        bank.lastError = error.message;
      }
    }
    setTimeout(tick, config.tickSeconds * 1000).unref();
  };
  setTimeout(tick, 5000).unref();

  // Reports and customer emails run apart from payments, so a slow report never delays a refund.
  const mailTick = async () => {
    for (const [tenant, bank] of banks) {
      for (const [name, work] of [['reports', bank.reports], ['alerts', bank.alerts]]) {
        try {
          const n = await work.tick();
          if (n) log(`[${tenant}] ${name}: ${n} handled`);
          bank[`${name}Error`] = null;
        } catch (error) {
          if (error.message !== bank[`${name}Error`]) log(`[${tenant}] ${name} failed: ${error.message}`);
          bank[`${name}Error`] = error.message;
        }
      }
    }
    setTimeout(mailTick, 20_000).unref();
  };
  setTimeout(mailTick, 8000).unref();

  const stop = () =>
    server.close(() => {
      for (const b of banks.values()) b.store.close();
      process.exit(0);
    });
  process.on('SIGTERM', stop);
  process.on('SIGINT', stop);
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  main().catch((error) => {
    console.error(`hub failed to start: ${error.message}`);
    process.exit(1);
  });
}
