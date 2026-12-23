// Xmylo compliance service: Prembly AML / PEP screening, BVN and NIN checks, compliance decisions and
// transfer limits for the core (Fineract) and internet banking. Internal only: no port is published.
//
// Every bank (Fineract tenant) is kept apart: its own database file, its own Fineract calls (tenant
// header), and its own keys. Callers name the bank in the X-Xmylo-Tenant header (the webhook in its path)
// and must present that bank's key, derived from the service's master keys: tenantKey(master, tenant).
// A key handed to one bank's systems (for example the webhook URL, which that bank's Fineract admins can
// see) is useless for any other bank.
//
//   GET  /healthz                                   liveness and last sweep per bank
//   POST /hooks/fineract/:tenant/:key/              Fineract webhook (a nudge; data is read back from Fineract).
//                                                   The key is in the path: Fineract's webhook client refuses query strings.
//   (X-Xmylo-Tenant and Authorization: Bearer <that bank's API key> on everything below)
//   GET  /internal/customers/:id/standing           tier, limits and whether transfers are allowed
//   POST /internal/customers/:id/review             screen again now
//   GET  /internal/customers/:id/events             that customer's audit trail
//   POST /internal/identity/lookup                  BVN / NIN lookup for auto-fill: names, date of birth, whether they match
//   POST /internal/transfers/assess                 check a transfer (own, beneficiary, external, bill); reserves the amount
//   POST /internal/transfers/:id/confirm            the transfer was sent
//   POST /internal/transfers/:id/release            it was not sent: give the reserved amount back
//   POST /internal/events                           a security event from internet banking, for the audit log
//   GET  /internal/audit/verify                     check the audit log's chain
//   POST /internal/liveness                         check a selfie: live, and the owner of the BVN / NIN
//   GET  /internal/customers/:id/controls           the customer's own limits and instant transfer opt-out (POST to change)
//   *    /internal/staff/...                        the staff console's Compliance section (staff.mjs), through the hub
import http from 'node:http';
import { mkdirSync } from 'node:fs';
import path from 'node:path';
import { pathToFileURL } from 'node:url';
import { createHash, createHmac, timingSafeEqual } from 'node:crypto';
import { createKorapayIdentity, createPrembly, createSimulator } from './providers.mjs';
import { createDojah, createQoreId } from './providers-ng.mjs';
import { createChain } from './provider-chain.mjs';
import { createWatchlists, SOURCES } from './watchlists.mjs';
import { registerStaffRoutes } from './staff.mjs';
import { openStore } from './store.mjs';
import { clientCredentials, createCore } from './core.mjs';
import { createEngine } from './engine.mjs';

const MAX_BODY = 64 * 1024;
const MAX_IMAGE_BODY = 6 * 1024 * 1024;
const MAX_LIST_BODY = 24 * 1024 * 1024;
const PROVIDERS = ['prembly', 'qoreid', 'dojah', 'korapay', 'simulator'];
// What each provider can do. Korapay looks up identities only; QoreID's liveness is only in its own SDK.
const CAN = { identity: PROVIDERS, screening: ['prembly', 'qoreid', 'dojah', 'simulator'], liveness: ['prembly', 'dojah', 'simulator'], face: ['prembly', 'qoreid', 'dojah', 'simulator'] };
const TENANT = /^[a-z][a-z0-9_-]{0,31}$/;

/** A bank's own key, derived from a master key. ./scripts/xmylo.sh derives the same value for the bank's internet banking. */
export const tenantKey = (master, tenant) => createHmac('sha256', master).update(`xmylo-tenant:${tenant}`).digest('hex');

export function loadConfig(env = process.env) {
  const need = (name) => {
    if (!env[name]) throw new Error(`${name} is not set.`);
    return env[name];
  };
  const bool = (v) => /^(1|true|yes)$/i.test(String(v ?? ''));
  let policy = {};
  if (env.XMYLO_COMPLIANCE_POLICY) {
    try {
      policy = JSON.parse(env.XMYLO_COMPLIANCE_POLICY);
    } catch {
      throw new Error('XMYLO_COMPLIANCE_POLICY is not valid JSON.');
    }
  }
  const tenants = String(env.XMYLO_TENANTS ?? 'default').split(',').map((t) => t.trim()).filter(Boolean);
  for (const t of tenants) if (!TENANT.test(t)) throw new Error(`XMYLO_TENANTS: "${t}" is not a valid tenant identifier.`);
  const has = { prembly: !!env.PREMBLY_API_KEY, qoreid: !!(env.QOREID_CLIENT_ID && env.QOREID_SECRET), dojah: !!(env.DOJAH_APP_ID && env.DOJAH_SECRET_KEY), korapay: !!env.KORAPAY_SECRET_KEY, simulator: true };
  /** Providers for one duty, in order: the bank's own list, or every provider with keys; the simulator only when there is none. */
  const order = (duty, setting) => {
    const asked = String(env[setting] || 'auto').toLowerCase().split(',').map((x) => x.trim()).filter(Boolean);
    if (asked.length === 1 && asked[0] === 'auto') {
      const real = CAN[duty].filter((p) => p !== 'simulator' && has[p]);
      return real.length ? real : ['simulator'];
    }
    for (const p of asked) {
      if (!CAN[duty].includes(p)) throw new Error(`${setting}: "${p}" is not one of auto, ${CAN[duty].join(', ')}.`);
      if (!has[p]) throw new Error(`${setting} names ${p}, but its keys are not set.`);
    }
    return asked;
  };
  const providers = {
    identity: order('identity', 'XMYLO_IDENTITY_PROVIDER'),
    screening: order('screening', 'XMYLO_SCREENING_PROVIDER'),
    liveness: order('liveness', 'XMYLO_LIVENESS_PROVIDER'),
    face: order('face', 'XMYLO_FACE_PROVIDER')
  };
  // Real identities checked against made-up ones, or the other way round, would be worse than no check.
  if (bool(env.XMYLO_REQUIRE_LIVE_PROVIDERS)) {
    for (const [duty, list] of Object.entries(providers)) if (list.includes('simulator')) throw new Error(`XMYLO_REQUIRE_LIVE_PROVIDERS is on, but ${duty} checks would use the simulator. Set a provider's keys.`);
  }
  const watchlistSources = String(env.XMYLO_WATCHLIST_SOURCES ?? '').split(',').map((x) => x.trim().toLowerCase()).filter(Boolean);
  for (const x of watchlistSources) if (!SOURCES[x]) throw new Error(`XMYLO_WATCHLIST_SOURCES: "${x}" is not one of ${Object.keys(SOURCES).join(', ')}.`);
  const screeningMode = (env.XMYLO_SCREENING_MODE || 'first').toLowerCase();
  if (!['first', 'both'].includes(screeningMode)) throw new Error('XMYLO_SCREENING_MODE must be first (the bank\'s lists, then a provider) or both.');
  if (env.XMYLO_NEW_ACTIVATION_HOURS) policy = { ...policy, newActivation: { hours: Number(env.XMYLO_NEW_ACTIVATION_HOURS), limit: policy.newActivation?.limit ?? 20_000 } };
  return {
    port: Number(env.PORT ?? 8080),
    host: env.HOST ?? '0.0.0.0',
    tenants,
    fineract: { baseUrl: env.FINERACT_UPSTREAM ?? 'https://fineract:8443', allowSelfSigned: bool(env.FINERACT_ALLOW_SELF_SIGNED) },
    login: {
      tokenUrl: env.XMYLO_OIDC_TOKEN_URL ?? 'http://keycloak:8080/realms/xmylo/protocol/openid-connect/token',
      clientId: env.XMYLO_COMPLIANCE_CLIENT_ID ?? 'xmylo-compliance',
      clientSecret: need('XMYLO_COMPLIANCE_CLIENT_SECRET')
    },
    apiKey: need('XMYLO_COMPLIANCE_API_KEY'),
    hookKey: need('XMYLO_COMPLIANCE_HOOK_KEY'),
    dataKey: need('XMYLO_COMPLIANCE_DATA_KEY'),
    dataDir: env.XMYLO_DATA_DIR ?? '/data',
    providers,
    watchlists: { sources: watchlistSources, mode: screeningMode, maxAgeDays: Number(env.XMYLO_WATCHLIST_MAX_AGE_DAYS || 7) },
    qoreid: { clientId: env.QOREID_CLIENT_ID ?? '', secret: env.QOREID_SECRET ?? '', ...(env.QOREID_BASE_URL ? { baseUrl: env.QOREID_BASE_URL } : {}), ...(env.QOREID_TOKEN_PATH ? { tokenPath: env.QOREID_TOKEN_PATH } : {}) },
    dojah: { appId: env.DOJAH_APP_ID ?? '', secretKey: env.DOJAH_SECRET_KEY ?? '', ...(env.DOJAH_BASE_URL ? { baseUrl: env.DOJAH_BASE_URL } : {}) },
    korapay: { secretKey: env.KORAPAY_SECRET_KEY ?? '', baseUrl: env.KORAPAY_BASE_URL || 'https://api.korapay.com' },
    requirePrembly: bool(env.XMYLO_REQUIRE_PREMBLY),
    prembly: { apiKey: env.PREMBLY_API_KEY ?? '', baseUrl: env.PREMBLY_BASE_URL || 'https://api.prembly.com' },
    adverseMedia: bool(env.XMYLO_ADVERSE_MEDIA),
    sweepSeconds: Math.max(10, Number(env.XMYLO_SWEEP_SECONDS ?? 60)),
    policy
  };
}

class HttpError extends Error {
  constructor(status, message) {
    super(message);
    this.status = status;
  }
}

const sameSecret = (given, expected) => {
  const a = createHash('sha256').update(String(given ?? '')).digest();
  const b = createHash('sha256').update(expected).digest();
  return timingSafeEqual(a, b);
};

const positiveId = (v, name) => {
  const n = Number(v);
  if (!Number.isSafeInteger(n) || n <= 0) throw new HttpError(400, `${name} must be a positive whole number.`);
  return n;
};
const optionalId = (v, name) => (v === null || v === undefined || v === '' ? null : positiveId(v, name));

async function readJson(req, limit = MAX_BODY) {
  if (!/^application\/json\b/i.test(req.headers['content-type'] ?? '')) throw new HttpError(415, 'Send JSON.');
  let size = 0;
  const chunks = [];
  for await (const chunk of req) {
    size += chunk.length;
    if (size > limit) throw new HttpError(413, 'Request too large.');
    chunks.push(chunk);
  }
  try {
    return chunks.length ? JSON.parse(Buffer.concat(chunks).toString('utf8')) : {};
  } catch {
    throw new HttpError(400, 'Request body is not valid JSON.');
  }
}

/**
 * @param {{ banks: Map<string, { engine: ReturnType<typeof createEngine>, store: ReturnType<typeof openStore> }>,
 *           apiKey: string, hookKey: string, log?: (l: string) => void, ready?: () => object }} deps
 *        apiKey / hookKey are the master keys; each bank's keys are derived from them.
 */
/** The key in the webhook's path. 160 bits, because Fineract stores at most 100 characters of the whole address. */
export const hookPathKey = (master, tenant) => tenantKey(master, tenant).slice(0, 40);

export function createHandler({ banks, apiKey, hookKey, log = console.log, ready = () => ({}) }) {
  const keys = new Map([...banks.keys()].map((t) => [t, { api: tenantKey(apiKey, t), hook: hookPathKey(hookKey, t) }]));
  const routes = [];
  const route = (method, pattern, handler, { maxBody = MAX_BODY } = {}) => {
    const names = [];
    routes.push({ method, names, handler, maxBody, regex: new RegExp(`^${pattern.replace(/:([a-z]+)/g, (_, k) => (names.push(k), '([^/]+)'))}$`) });
  };
  const actorOf = (body) => (typeof body?.actor === 'string' ? body.actor.slice(0, 100) : null);

  route('GET', '/internal/customers/:id/standing', ({ bank, params }) => bank.engine.standing(positiveId(params.id, 'id')));
  route('POST', '/internal/customers/:id/review', async ({ bank, params }) => {
    const state = await bank.engine.review(positiveId(params.id, 'id'), { force: true, reason: 'requested' });
    return state ? { result: state.result, tier: state.tier, gateOpen: state.gateOpen, hold: state.hold } : { result: null };
  });
  route('GET', '/internal/customers/:id/events', ({ bank, params }) => ({ events: bank.store.recentEvents(positiveId(params.id, 'id'), 100) }));
  route('POST', '/internal/transfers/assess', ({ bank, body }) => {
    const amount = Number(body?.amount);
    if (!Number.isFinite(amount) || amount <= 0 || amount > 1e12) throw new HttpError(400, 'amount must be a positive number.');
    if (!['own', 'beneficiary', 'external', 'bill'].includes(body?.kind)) throw new HttpError(400, 'kind must be own, beneficiary, external or bill.');
    const added = body?.beneficiaryAddedAt ? new Date(body.beneficiaryAddedAt).getTime() : null;
    if (added !== null && !Number.isFinite(added)) throw new HttpError(400, 'beneficiaryAddedAt is not a date.');
    return bank.engine.assess({
      clientId: positiveId(body?.clientId, 'clientId'),
      kind: body.kind,
      amount,
      toClientId: optionalId(body?.toClientId, 'toClientId'),
      toAccountId: optionalId(body?.toAccountId, 'toAccountId'),
      beneficiaryAddedAt: added,
      activatedAt: Number.isFinite(Number(body?.activatedAt)) && body?.activatedAt ? Number(body.activatedAt) : null,
      livenessId: typeof body?.livenessId === 'string' ? body.livenessId.slice(0, 40) : null,
      // On a joint or company account the selfie is the approving signatory's, not the account owner's.
      ...(body?.livenessClientId ? { livenessClientId: positiveId(body.livenessClientId, 'livenessClientId') } : {}),
      actor: actorOf(body)
    });
  });
  route('POST', '/internal/identity/lookup', ({ bank, body }) => {
    const id = (v) => (v === null || v === undefined || v === '' ? null : String(v).replace(/\s+/g, ''));
    const bvn = id(body?.bvn);
    const nin = id(body?.nin);
    if (!bvn && !nin) throw new HttpError(400, 'Give a BVN, a NIN or both.');
    const purpose = String(body?.purpose ?? 'onboarding');
    if (!/^[a-z][a-z_]{2,39}$/.test(purpose)) throw new HttpError(400, 'purpose must be lower_snake_case.');
    return bank.engine.lookup({ bvn, nin, purpose, actor: actorOf(body), clientId: optionalId(body?.clientId, 'clientId') });
  });
  route('POST', '/internal/transfers/:id/confirm', ({ bank, params, body }) =>
    bank.engine.confirm(params.id, { reference: body?.reference ? String(body.reference).slice(0, 60) : null, actor: actorOf(body) })
  );
  route('POST', '/internal/transfers/:id/release', ({ bank, params, body }) => bank.engine.release(params.id, { actor: actorOf(body) }));
  route('POST', '/internal/events', ({ bank, body }) => {
    const type = String(body?.type ?? '');
    if (!/^[a-z][a-z_]{2,39}$/.test(type)) throw new HttpError(400, 'type must be lower_snake_case.');
    const detail = body?.detail && typeof body.detail === 'object' ? body.detail : {};
    if (JSON.stringify(detail).length > 4000) throw new HttpError(413, 'detail is too large.');
    return { seq: bank.store.audit(type, { actor: actorOf(body), clientId: optionalId(body?.clientId, 'clientId'), detail }) };
  });
  route('GET', '/internal/audit/verify', ({ bank }) => bank.store.verifyAudit());
  route(
    'POST',
    '/internal/liveness',
    ({ bank, body }) => {
      const image = typeof body?.image === 'string' ? body.image : '';
      if (!/^(data:image\/(jpeg|png);base64,)?[A-Za-z0-9+/=]+$/.test(image)) throw new HttpError(400, 'image must be a JPEG or PNG, base64.');
      const clientId = optionalId(body?.clientId, 'clientId');
      const number = (v) => (/^\d{11}$/.test(String(v ?? '')) ? String(v) : null);
      return bank.engine.checkLiveness({ clientId, image, amount: Math.max(0, Number(body?.amount) || 0), purpose: /^[a-z_]{3,40}$/.test(body?.purpose ?? '') ? body.purpose : 'transfer', bvn: clientId ? null : number(body?.bvn), nin: clientId ? null : number(body?.nin), actor: actorOf(body) });
    },
    { maxBody: MAX_IMAGE_BODY }
  );
  route('GET', '/internal/customers/:id/controls', ({ bank, params }) => bank.engine.controlsOf(positiveId(params.id, 'id')));
  route('POST', '/internal/customers/:id/controls', ({ bank, params, body }) => {
    const limit = (v, name) => {
      if (v === undefined || v === null) return v;
      if (!(Number(v) > 0)) throw new HttpError(400, `${name} must be more than zero.`);
      return Number(v);
    };
    return bank.engine.setControls(positiveId(params.id, 'id'), {
      instantTransfers: typeof body?.instantTransfers === 'boolean' ? body.instantTransfers : undefined,
      optOutDays: Number.isInteger(body?.optOutDays) && body.optOutDays > 0 ? body.optOutDays : null,
      perTransfer: limit(body?.perTransfer, 'perTransfer'), daily: limit(body?.daily, 'daily'), actor: actorOf(body)
    });
  });
  registerStaffRoutes({ route, HttpError, positiveId, optionalId, maxListBody: MAX_LIST_BODY });

  return async (req, res) => {
    const send = (status, data) => {
      res.writeHead(status, { 'Content-Type': 'application/json; charset=utf-8', 'Cache-Control': 'no-store', 'X-Content-Type-Options': 'nosniff' });
      res.end(JSON.stringify(data));
    };
    const url = new URL(req.url ?? '/', 'http://compliance');
    try {
      if (url.pathname === '/healthz' && req.method === 'GET') {
        return send(200, { ok: true, banks: Object.fromEntries([...banks].map(([t, b]) => [t, b.engine.status()])), ...ready() });
      }

      const hook = /^\/hooks\/fineract\/([^/]+)\/([^/]+)\/?$/.exec(url.pathname);
      if (hook) {
        if (req.method !== 'POST') throw new HttpError(405, 'Method not allowed.');
        const tenant = decodeURIComponent(hook[1]);
        const bank = banks.get(tenant);
        // Same answer for an unknown bank and a wrong key: the hook URL reveals nothing about other banks.
        if (!bank || !sameSecret(decodeURIComponent(hook[2]), keys.get(tenant).hook)) throw new HttpError(401, 'Unknown hook key.');
        const sentFor = String(req.headers['fineract-platform-tenantid'] ?? tenant);
        if (sentFor !== tenant) throw new HttpError(400, 'Tenant header does not match the hook URL.');
        const body = await readJson(req).catch(() => ({}));
        const clientId = bank.engine.onHook({ entity: req.headers['x-fineract-entity'] ?? '', action: req.headers['x-fineract-action'] ?? '', body });
        return send(202, { queued: clientId });
      }

      if (!url.pathname.startsWith('/internal/')) throw new HttpError(404, 'Not found.');
      const tenant = String(req.headers['x-xmylo-tenant'] ?? '');
      const bank = banks.get(tenant);
      const auth = String(req.headers.authorization ?? '');
      if (!bank || !auth.startsWith('Bearer ') || !sameSecret(auth.slice(7), keys.get(tenant).api)) throw new HttpError(401, 'Unauthorised.');
      for (const r of routes) {
        const m = r.regex.exec(url.pathname);
        if (!m || r.method !== req.method) continue;
        const params = Object.fromEntries(r.names.map((k, i) => [k, decodeURIComponent(m[i + 1])]));
        const body = req.method === 'POST' ? await readJson(req, r.maxBody) : null;
        return send(200, await r.handler({ bank, params, body, req, query: url.searchParams }));
      }
      throw new HttpError(404, 'Not found.');
    } catch (error) {
      if (error instanceof HttpError) return send(error.status, { error: error.message });
      log(`${req.method} ${url.pathname} failed: ${error.message}`);
      return send(503, { error: 'The compliance service could not finish this request. Try again shortly.' });
    }
  };
}

async function main() {
  const config = loadConfig();
  const log = (line) => console.log(`${new Date().toISOString()} ${line}`);
  mkdirSync(config.dataDir, { recursive: true });
  if (config.requirePrembly && !config.prembly.apiKey) throw new Error('XMYLO_REQUIRE_PREMBLY is set but PREMBLY_API_KEY is empty.');
  const made = {};
  const make = {
    prembly: () => createPrembly({ ...config.prembly, adverseMedia: config.adverseMedia }),
    qoreid: () => createQoreId(config.qoreid),
    dojah: () => createDojah({ ...config.dojah, adverseMedia: config.adverseMedia }),
    korapay: () => createKorapayIdentity(config.korapay),
    simulator: () => createSimulator()
  };
  const chainOf = (names) => names.map((n) => (made[n] ??= make[n]()));
  const chain = createChain({ identity: chainOf(config.providers.identity), screening: chainOf(config.providers.screening), liveness: chainOf(config.providers.liveness), face: chainOf(config.providers.face), log });
  for (const [duty, names] of Object.entries(config.providers)) {
    log(`${duty} checks: ${names.join(', then ')}${names.includes('simulator') ? '  WARNING: the SIMULATOR answers with fictional records' : ''}`);
  }
  // One login for the platform service; the gateway in front of Fineract lets it act for each bank named
  // in the tenant header, and each bank's Fineract has its own xmylo-compliance user with a narrow role.
  const token = clientCredentials(config.login);
  const banks = new Map();
  for (const tenant of config.tenants) {
    const store = openStore({ file: path.join(config.dataDir, `compliance-${tenant}.db`), dataKey: tenantKey(config.dataKey, tenant) });
    const core = createCore({ ...config.fineract, tenant, token });
    const watchlists = createWatchlists({ store, backup: chain, ...config.watchlists, log: (l) => log(`[${tenant}] ${l}`) });
    const provider = { ...chain, screen: watchlists.screen };
    const engine = createEngine({ core, provider, store, policy: config.policy, adverseMedia: config.adverseMedia, log: (l) => log(`[${tenant}] ${l}`) });
    banks.set(tenant, { engine, store, watchlists, lastError: null });
  }

  const server = http.createServer(
    createHandler({ banks, apiKey: config.apiKey, hookKey: config.hookKey, log, ready: () => ({ errors: Object.fromEntries([...banks].map(([t, b]) => [t, b.lastError])) }) })
  );
  server.requestTimeout = 60_000;
  server.headersTimeout = 15_000;
  server.listen(config.port, config.host, () => log(`compliance service listening on ${config.host}:${config.port} for ${config.tenants.join(', ')}`));

  const tick = async () => {
    for (const [tenant, bank] of banks) {
      try {
        if (config.watchlists.sources.length && (await bank.watchlists.refresh())) bank.store.screenEveryoneAgain();
        const r = await bank.engine.sweep();
        if (bank.lastError) log(`[${tenant}] sweep ok again`);
        bank.lastError = null;
        if (r.looked) log(`[${tenant}] sweep: looked at ${r.looked} customer(s), ${r.failed} failed`);
      } catch (error) {
        if (error.message !== bank.lastError) log(`[${tenant}] sweep failed: ${error.message}`);
        bank.lastError = error.message;
      }
    }
    setTimeout(tick, config.sweepSeconds * 1000).unref();
  };
  setTimeout(tick, 5000).unref();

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
    console.error(`compliance service failed to start: ${error.message}`);
    process.exit(1);
  });
}
