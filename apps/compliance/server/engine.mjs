// The compliance rules: screening customers, applying compliance officers' decisions, and checking
// internet banking transfers.
//
// Customers
//  - Each customer is screened against sanctions and PEP lists when they are created, when their name
//    or date of birth changes, and again every `rescreenDays`. Their BVN and NIN (customer identifiers in
//    Fineract) are looked up and must belong to them.
//  - A possible match, or an ID that doesn't belong to the customer, needs a compliance officer. Until they
//    decide (xmylo_compliance_review in the staff console), a pending customer cannot be activated, and
//    for sanctions or ID problems internet banking transfers are held.
//  - "True match - restrict account" blocks debits on all the customer's savings accounts in Fineract,
//    so no channel can move money out. Changing the decision lifts the blocks this service made.
//  - A customer can be activated only with at least one verified BVN or NIN and no open matches.
// Transfers (internet banking, to someone else)
//  - KYC tier limits per transfer and per day, a lower limit for a beneficiary's first 24 hours, a pause
//    after many transfers in an hour, and no transfers to or from restricted customers.
//  - Large transfers (the NFIU reporting threshold) are allowed but noted on the customer for compliance.
import { randomUUID } from 'node:crypto';
import { ProviderError, isoDate, namesAgree } from './providers.mjs';
import { DATATABLES, DECISIONS, IDENTIFIER_TYPES, RESULTS, TIERS, higherTier } from './schema.mjs';
import { CoreError } from './core.mjs';

export const DEFAULT_POLICY = {
  matchThreshold: 80, // name match (%) at which a list entry needs a person to look at it
  rescreenDays: 30, // sanctions and PEP lists change: screen everyone again this often
  identityMaxAgeDays: 365, // reuse a BVN / NIN answer this long (each lookup is billed)
  retryMinutes: 15, // after a provider error
  providerCallsPerSweep: 30, // spread a backlog over several sweeps (cost and Prembly's rate limits)
  fullPassMinutes: 15, // settled customers are looked at again this often (decision or tier changes)
  // CBN three-tier KYC. Limits are naira; maxBalance null means no cap. These are the figures banks and KYC
  // vendors commonly apply; confirm them against the current CBN circulars before going live and override
  // with XMYLO_COMPLIANCE_POLICY. How a customer reaches each tier:
  //  - Tier 1: a verified BVN or NIN (name and date of birth must agree with the bank's record).
  //  - Tier 2: BVN and NIN both verified (CBN: both are needed above Tier 1), plus an ID document and a
  //    residential address on the xmylo_kyc_profile tab. Granted automatically.
  //  - Tier 3: a compliance officer sets it on the xmylo_compliance_review tab after checking proof of address.
  tiers: {
    Unverified: { perTransfer: 0, daily: 0, maxBalance: 0 },
    'Tier 1': { perTransfer: 50_000, daily: 50_000, maxBalance: 300_000 },
    'Tier 2': { perTransfer: 200_000, daily: 200_000, maxBalance: 500_000 },
    'Tier 3': { perTransfer: 5_000_000, daily: 5_000_000, maxBalance: null }
  },
  newBeneficiary: { hours: 24, limit: 50_000 },
  velocity: { count: 10, minutes: 60 },
  // A live selfie, matched to the BVN / NIN photo, before a large transfer: one at or above perTransfer, or
  // one that takes the day's total to dailyTotal (so a large sum cannot simply be split up).
  liveness: { perTransfer: 500_000, dailyTotal: 1_000_000, passMark: 80, validMinutes: 10, maxFailures: 5, requireFaceMatch: true },
  // CBN circular PSP/DIR/PUB/CIR/001/001 (12 March 2026, in force 1 July 2026): transfers from a newly
  // activated app are capped at NGN 20,000 for the first 24 hours; customers may opt out of instant
  // transfers and choose their own limits, up to NGN 25m (individuals) and NGN 250m (companies).
  newActivation: { hours: 24, limit: 20_000 },
  ceilings: { individual: 25_000_000, corporate: 250_000_000 },
  reportingThreshold: 5_000_000, // NFIU currency transaction report threshold for individuals
  strDueHours: 24, // a suspicious transaction report is due at the NFIU within 24 hours
  ctrDueDays: 7, // a currency transaction report within 7 days
  reservationMinutes: 5
};

const LAGOS_OFFSET_MS = 3_600_000; // West Africa Time, UTC+1, no daylight saving
const DAY_MS = 86_400_000;
const dayStart = (t) => Math.floor((t + LAGOS_OFFSET_MS) / DAY_MS) * DAY_MS - LAGOS_OFFSET_MS;
const lagos = (t) => new Date(t + LAGOS_OFFSET_MS).toISOString();
const lagosDateTime = (t) => lagos(t).slice(0, 19).replace('T', ' ');
const lagosDate = (t) => lagos(t).slice(0, 10);
export const naira = (n) => `₦${Number(n).toLocaleString('en-NG', { minimumFractionDigits: 0, maximumFractionDigits: 2 })}`;

const IDENTITY_PROBLEMS = new Set(['Not found', 'Watchlisted', 'Name mismatch', 'Date of birth mismatch', 'Invalid number']);
const DATE_FORMATS = { locale: 'en', dateFormat: 'yyyy-MM-dd', dateTimeFormat: 'yyyy-MM-dd HH:mm:ss' };
const PENDING = 100;
const ACTIVE = 300;

/** Fineract datetimes come back as [y, m, d, h, min, s, ns] in UTC. */
const fromFineract = (v) => (Array.isArray(v) ? Date.UTC(v[0], v[1] - 1, v[2], v[3] ?? 0, v[4] ?? 0, v[5] ?? 0) : null);

function personOf(c) {
  if (c.legalForm?.id === 2) {
    const parts = String(c.fullname ?? c.displayName ?? '').trim().split(/\s+/);
    return { firstName: parts[0] ?? '', middleName: null, lastName: parts.slice(1).join(' ') || parts[0] || '', dateOfBirth: null, gender: null };
  }
  const gender = /^(male|female)$/i.test(c.gender?.name ?? '') ? c.gender.name : null;
  return { firstName: c.firstname ?? '', middleName: c.middlename || null, lastName: c.lastname ?? '', dateOfBirth: isoDate(c.dateOfBirth), gender };
}

function identityOutcome(answer, person) {
  if (!answer) return 'Check pending';
  if (answer.status === 'not_found') return 'Not found';
  if (answer.status === 'watchlisted' || answer.watchlisted) return 'Watchlisted';
  if (!namesAgree(answer, person)) return 'Name mismatch';
  if (answer.dateOfBirth && person.dateOfBirth && answer.dateOfBirth !== person.dateOfBirth) return 'Date of birth mismatch';
  return 'Verified';
}

const plural = (n, one, many) => `${n} ${n === 1 ? one : many}`;
const describeMatch = (m) => [m.name, `${m.score}% name match`, m.source, m.details].filter(Boolean).join(' - ');

/**
 * @param {{ core: ReturnType<typeof import('./core.mjs').createCore>,
 *           provider: { name: string, mode: string, screen: Function, verifyBvn: Function, verifyNin: Function },
 *           store: ReturnType<typeof import('./store.mjs').openStore>,
 *           policy?: Partial<typeof DEFAULT_POLICY>, adverseMedia?: boolean,
 *           log?: (line: string) => void, now?: () => number }} deps
 */
export function createEngine({ core, provider, store, policy: overrides = {}, adverseMedia = false, log = console.log, now = () => Date.now() }) {
  const policy = { ...DEFAULT_POLICY, ...overrides, tiers: { ...DEFAULT_POLICY.tiers, ...(overrides.tiers ?? {}) } };
  const locks = new Map();
  let lastFullPass = 0;
  let lastSweep = null;

  /** Runs one piece of work per customer at a time, in order. */
  function serial(clientId, fn) {
    const next = (locks.get(clientId) ?? Promise.resolve()).catch(() => {}).then(fn);
    locks.set(clientId, next);
    next.finally(() => locks.get(clientId) === next && locks.delete(clientId)).catch(() => {});
    return next;
  }

  // -------- Fineract datatables

  async function readRow(table, clientId) {
    const r = await core.get(`datatables/${table}/${clientId}?genericResultSet=true`);
    const row = r?.data?.[0]?.row;
    if (!row) return null;
    const out = {};
    (r.columnHeaders ?? []).forEach((h, i) => {
      let value = row[i];
      if (h.columnDisplayType === 'CODELOOKUP' && value != null) value = h.columnValues?.find((cv) => cv.id === value)?.value ?? null;
      out[h.columnName.includes('_cd_') ? h.columnName.split('_cd_')[1] : h.columnName] = value;
    });
    out.updatedAt = fromFineract(out.updated_at) ?? fromFineract(out.created_at);
    return out;
  }

  async function upsertRow(table, clientId, values, exists) {
    const body = { ...values, ...DATE_FORMATS };
    if (exists) {
      try {
        return await core.put(`datatables/${table}/${clientId}`, body);
      } catch (error) {
        if (!(error instanceof CoreError) || ![404, 400].includes(error.status)) throw error;
      }
    }
    try {
      return await core.post(`datatables/${table}/${clientId}`, body);
    } catch (error) {
      if (error instanceof CoreError && !exists) return core.put(`datatables/${table}/${clientId}`, body);
      throw error;
    }
  }

  async function note(clientId, text) {
    try {
      await core.post(`clients/${clientId}/notes`, { note: `Compliance: ${text}`.slice(0, 1000) });
    } catch (error) {
      log(`could not add a note to client ${clientId}: ${error.message}`);
    }
  }

  async function identifiersOf(clientId) {
    const list = await core.get(`clients/${clientId}/identifiers`);
    const ids = {};
    for (const i of Array.isArray(list) ? list : []) {
      if (/inactive/i.test(String(i.status ?? ''))) continue;
      const type = String(i.documentType?.name ?? '').trim().toUpperCase();
      const key = String(i.documentKey ?? '').replace(/\s+/g, '');
      if (type === IDENTIFIER_TYPES.bvn) ids.bvn = key;
      if (type === IDENTIFIER_TYPES.nin) ids.nin = key;
    }
    return ids;
  }

  // -------- one customer

  /**
   * Brings one customer up to date: identity checks, screening when due, the officer's decision, and
   * what Fineract shows and enforces. Returns the saved state, or null for closed or rejected customers.
   * @param {number} clientId
   * @param {{ force?: boolean, reason?: string, budget?: { left: number } }} [options]
   */
  function review(clientId, options = {}) {
    return serial(clientId, () => reviewNow(clientId, options));
  }

  async function reviewNow(clientId, { force = false, reason = 'check', budget = null } = {}) {
    const t = now();
    const prev = store.customer(clientId) ?? {};
    const client = await core.get(`clients/${clientId}`);
    const status = client?.status?.id;
    if (status !== PENDING && status !== ACTIVE) {
      if (prev.result) store.saveCustomer(clientId, { ...prev, closed: true, nextDueAt: Number.MAX_SAFE_INTEGER });
      return null;
    }
    const person = personOf(client);
    const spend = () => {
      if (!budget) return true;
      if (budget.left <= 0) return false;
      budget.left--;
      return true;
    };
    let providerError = null;

    // Identity: BVN and NIN must belong to this customer.
    const numbers = await identifiersOf(clientId);
    const identity = {};
    for (const type of ['bvn', 'nin']) {
      const number = numbers[type];
      if (!number) {
        identity[type] = { outcome: 'Not provided' };
        continue;
      }
      if (!/^\d{11}$/.test(number)) {
        identity[type] = { outcome: 'Invalid number' };
        continue;
      }
      const key = store.idKey(type, number);
      let cached = store.identity(key);
      if (!cached || t - cached.checkedAt > policy.identityMaxAgeDays * DAY_MS) {
        if (!spend()) {
          identity[type] = { key, outcome: prev.identity?.[type]?.key === key ? prev.identity[type].outcome : 'Check pending' };
          continue;
        }
        try {
          const answer = await (type === 'bvn' ? provider.verifyBvn(number, person) : provider.verifyNin(number, person));
          store.saveIdentity(key, type, answer);
          store.audit('identity_checked', { clientId, detail: { type: IDENTIFIER_TYPES[type], provider: provider.name, status: answer.status } });
          cached = { answer, checkedAt: t };
        } catch (error) {
          if (!(error instanceof ProviderError)) throw error;
          providerError ??= error;
          identity[type] = { key, outcome: prev.identity?.[type]?.key === key ? prev.identity[type].outcome : 'Check failed' };
          continue;
        }
      }
      identity[type] = { key, outcome: identityOutcome(cached.answer, person), record: cached.answer };
    }

    // Sanctions, PEP and adverse media lists.
    const personKey = store.fingerprint(person.firstName, person.middleName ?? '', person.lastName, person.dateOfBirth ?? '');
    let screening = prev.screening ?? null;
    let screenedAt = prev.screenedAt ?? null;
    const due = !screening || prev.personKey !== personKey || force || t >= (screenedAt ?? 0) + policy.rescreenDays * DAY_MS;
    // After a provider error, wait until the retry time (unless asked, or the name changed).
    const backingOff = !!prev.retryAt && prev.retryAt > t && !force && prev.personKey === personKey;
    if (due && !backingOff && spend()) {
      try {
        screening = await provider.screen(person);
        screenedAt = t;
        store.audit('screened', {
          clientId,
          detail: { provider: provider.name, reference: screening.reference, sanctions: screening.sanctions.length, pep: screening.pep.length, adverseMedia: screening.adverseMedia.length, reason }
        });
      } catch (error) {
        if (!(error instanceof ProviderError)) throw error;
        providerError ??= error;
        if (prev.personKey !== personKey) screening = null; // an old answer was about someone else's name
      }
    }

    const threshold = policy.matchThreshold;
    const strong = (list) => (list ?? []).filter((m) => m.score >= threshold);
    const hits = { sanctions: strong(screening?.sanctions), pep: strong(screening?.pep), adverseMedia: strong(screening?.adverseMedia) };
    const problems = ['bvn', 'nin'].filter((x) => IDENTITY_PROBLEMS.has(identity[x].outcome)).map((x) => `${IDENTIFIER_TYPES[x]}: ${identity[x].outcome}`);
    const identityVerified = ['bvn', 'nin'].some((x) => identity[x].outcome === 'Verified');
    const identityProvided = !!(numbers.bvn || numbers.nin);
    const needsReview = hits.sanctions.length + hits.pep.length + hits.adverseMedia.length + problems.length > 0;
    const hitKey = needsReview
      ? store.fingerprint(JSON.stringify([hits.sanctions.map((m) => m.name).sort(), hits.pep.map((m) => m.name).sort(), hits.adverseMedia.map((m) => m.name).sort(), problems.sort()]))
      : null;
    const openedAt = needsReview ? (prev.hitKey === hitKey && prev.openedAt ? prev.openedAt : t) : null;

    // The compliance officer's decision. "Restrict" always applies; "clear" and "approve with EDD" only
    // when made after this set of matches came up, so an old clearance never waves through new matches.
    const row = await readRow(DATATABLES.review.name, clientId);
    const decided = row?.screening_decision ?? null;
    let result;
    let decision = null;
    if (decided === DECISIONS.restrict) {
      result = RESULTS.restricted;
      decision = decided;
    } else if (needsReview) {
      const current = decided && ((prev.decisionKey === hitKey && prev.decision === decided) || (row.updatedAt && row.updatedAt >= openedAt - 1000));
      if (current && decided === DECISIONS.clear) result = RESULTS.cleared;
      else if (current && decided === DECISIONS.edd) result = RESULTS.edd;
      else result = RESULTS.review;
      if (current) decision = decided;
    } else if (!screening) {
      result = RESULTS.failed;
    } else if (!identityVerified) {
      result = RESULTS.waiting;
    } else {
      result = RESULTS.clear;
    }

    const identityAccepted = identityVerified || (!!decision && decision !== DECISIONS.restrict && identityProvided);
    // Tier: what the evidence supports, or what a compliance officer set if that is higher.
    const profile = await readRow(DATATABLES.kyc.name, clientId).catch((error) => {
      if (error instanceof CoreError && [400, 403, 404].includes(error.status)) return null; // table not created yet
      throw error;
    });
    const bothVerified = identity.bvn.outcome === 'Verified' && identity.nin.outcome === 'Verified';
    const evidenceTier = bothVerified && profile?.id_document_number && profile?.residential_address ? 'Tier 2' : 'Tier 1';
    const officerTier = TIERS.includes(row?.kyc_tier) ? row.kyc_tier : null;
    const tier = result === RESULTS.restricted || !identityAccepted ? 'Unverified' : higherTier(evidenceTier, officerTier);
    const gateOpen = [RESULTS.clear, RESULTS.cleared, RESULTS.edd].includes(result) && identityAccepted;
    const hold = result === RESULTS.review && (hits.sanctions.length > 0 || problems.length > 0);
    const screenedOnce = !!screening || !!prev.screenedOnce;

    // Restriction: block debits in Fineract itself, and lift only the blocks this service made.
    let blocked = [...(prev.blocked ?? [])];
    if (result === RESULTS.restricted) {
      const accounts = (await core.get(`clients/${clientId}/accounts`))?.savingsAccounts ?? [];
      for (const a of accounts) {
        if (!a.status?.active || a.subStatus?.blockDebit || a.subStatus?.block || blocked.includes(a.id)) continue;
        await core.post(`savingsaccounts/${a.id}?command=blockDebit`, { reasonForBlock: 'Compliance: true match on sanctions / PEP screening' });
        blocked.push(a.id);
        store.audit('debits_blocked', { clientId, detail: { savingsAccountId: a.id } });
      }
    } else if (blocked.length) {
      for (const id of blocked) {
        try {
          await core.post(`savingsaccounts/${id}?command=unblockDebit`, {});
        } catch (error) {
          if (!(error instanceof CoreError) || !/not\.blocked|not blocked/i.test(JSON.stringify(error.body ?? ''))) throw error;
        }
        store.audit('debits_unblocked', { clientId, detail: { savingsAccountId: id } });
      }
      blocked = [];
    }

    // Activation gate.
    let gateWas = prev.gateOpen;
    if (gateWas === undefined) gateWas = !!(await readRow(DATATABLES.clearance.name, clientId));
    if (gateOpen && !gateWas) {
      await upsertRow(DATATABLES.clearance.name, clientId, { cleared_at: lagosDateTime(t), basis: decision ? `Compliance review: ${decision}` : 'Automatic: no matches, ID verified' }, false);
      store.audit('activation_cleared', { clientId, detail: { basis: decision ?? 'automatic' } });
    } else if (!gateOpen && gateWas) {
      await core.delete(`datatables/${DATATABLES.clearance.name}/${clientId}`).catch((error) => {
        if (!(error instanceof CoreError) || error.status !== 404) throw error;
      });
      store.audit('activation_blocked', { clientId, detail: { result } });
    }

    // What staff see on the customer's page.
    const retryAt = providerError ? t + policy.retryMinutes * 60_000 : backingOff ? prev.retryAt : null;
    const lastError = providerError?.message ?? (backingOff ? prev.lastError : null);
    const nextScreening = (screenedAt ?? t) + policy.rescreenDays * DAY_MS;
    const summary = (strongOnes, all) => {
      const weak = (all?.length ?? 0) - strongOnes.length;
      const base = strongOnes.length ? plural(strongOnes.length, 'possible match', 'possible matches') : 'No match';
      return weak > 0 ? `${base} (${weak} below ${threshold}%)` : base;
    };
    const details = [
      ...hits.sanctions.map((m) => `Sanctions: ${describeMatch(m)}`),
      ...hits.pep.map((m) => `PEP: ${describeMatch(m)}`),
      ...hits.adverseMedia.map((m) => `Adverse media: ${describeMatch(m)}`),
      ...['bvn', 'nin']
        .filter((x) => identity[x].outcome === 'Name mismatch' || identity[x].outcome === 'Date of birth mismatch')
        .map((x) => {
          const r = identity[x].record ?? {};
          return `${IDENTIFIER_TYPES[x]} record: ${[r.firstName, r.middleName, r.lastName].filter(Boolean).join(' ') || 'no name'}${r.dateOfBirth ? `, born ${r.dateOfBirth}` : ''}`;
        }),
      ...(decision ? [`Decision applied: ${decision}`] : []),
      ...(result === RESULTS.review ? ['Next step: a compliance officer records a decision in the xmylo_compliance_review tab.'] : []),
      ...(lastError ? [`Last attempt failed: ${lastError} Trying again after ${lagosDateTime(retryAt)}.`] : [])
    ];
    const transfers =
      result === RESULTS.restricted ? 'Blocked (debits blocked in Fineract)'
      : hold ? 'Held until review'
      : !screenedOnce ? 'Held until first screening'
      : tier === 'Unverified' ? 'Own accounts only (no verified BVN or NIN)'
      : `${tier} limits: ${naira(policy.tiers[tier].daily)} a day`;
    const view = {
      result,
      transfers,
      sanctions: screening ? summary(hits.sanctions, screening.sanctions) : 'Not screened',
      pep: screening ? summary(hits.pep, screening.pep) : 'Not screened',
      adverse_media: !screening ? 'Not screened' : adverseMedia || screening.adverseMedia?.length ? summary(hits.adverseMedia, screening.adverseMedia) : 'Not checked',
      bvn_check: identity.bvn.outcome,
      nin_check: identity.nin.outcome,
      risk_rating: result === RESULTS.restricted || hits.sanctions.length || hits.pep.length || result === RESULTS.edd ? 'High' : needsReview ? 'Medium' : 'Low',
      kyc_tier: tier,
      match_details: details.join('\n').slice(0, 4000) || 'None',
      provider: `${screening?.provider ?? provider.name}${provider.mode === 'sandbox' ? ' (sandbox)' : ''}`.slice(0, 40),
      reference: screening?.reference ?? '',
      screened_at: screenedAt ? lagosDateTime(screenedAt) : null,
      next_screening: lagosDate(nextScreening)
    };
    const viewKey = store.fingerprint(JSON.stringify(view));
    if (viewKey !== prev.viewKey) await upsertRow(DATATABLES.screening.name, clientId, view, !!prev.rowWritten);

    if (result !== prev.result) {
      store.audit('result_changed', { clientId, detail: { from: prev.result ?? null, to: result, decision, reason } });
      if (prev.result || result !== RESULTS.clear) {
        const why = details.filter((d) => !d.startsWith('Next step')).slice(0, 3).join('; ');
        await note(clientId, `screening result is now "${result}"${why ? `. ${why}` : ''}. Transfers: ${transfers}.`);
      }
    }

    if (result === RESULTS.review && prev.hitKey !== hitKey) {
      store.openCase({
        kind: 'screening', openKey: `screening:${clientId}:${hitKey}`, clientId, dueAt: t + DAY_MS,
        title: hits.sanctions.length ? 'Possible sanctions match' : hits.pep.length ? 'Possible PEP match' : hits.adverseMedia.length ? 'Adverse media match' : 'BVN or NIN does not match the customer',
        detail: { matches: details.filter((d) => !d.startsWith('Next step')), provider: screening?.provider ?? provider.name, reference: screening?.reference ?? null }
      });
    }

    const state = {
      name: person.lastName ? [person.firstName, person.lastName].filter(Boolean).join(' ') : null,
      hits: { sanctions: hits.sanctions.length, pep: hits.pep.length, adverseMedia: hits.adverseMedia.length },
      result,
      hold,
      tier,
      gateOpen,
      screenedOnce,
      identity: { bvn: { key: identity.bvn.key, outcome: identity.bvn.outcome }, nin: { key: identity.nin.key, outcome: identity.nin.outcome } },
      screening,
      screenedAt,
      personKey,
      hitKey,
      openedAt,
      decision,
      decisionKey: decision ? hitKey : null,
      blocked,
      viewKey,
      rowWritten: true,
      lastError,
      retryAt,
      lastVelocityNoteAt: prev.lastVelocityNoteAt ?? 0,
      nextDueAt: Math.min(nextScreening, retryAt ?? Infinity),
      checkedAt: t
    };
    store.saveCustomer(clientId, state);
    if (providerError) log(`client ${clientId}: provider error: ${providerError.message}`);
    return state;
  }

  // -------- everyone

  /** Looks at every pending and active customer that needs it. */
  async function sweep() {
    const t = now();
    const full = t - lastFullPass >= policy.fullPassMinutes * 60_000;
    const budget = { left: policy.providerCallsPerSweep };
    const settled = new Set([RESULTS.clear]);
    let looked = 0;
    let failed = 0;
    for (let offset = 0; ; offset += 200) {
      const page = await core.get(`clients?offset=${offset}&limit=200&orderBy=id&sortOrder=ASC`);
      const items = page?.pageItems ?? [];
      for (const c of items) {
        if (![PENDING, ACTIVE].includes(c.status?.id)) continue;
        const state = store.customer(c.id);
        const due = !state || full || !settled.has(state.result) || (state.nextDueAt ?? 0) <= t;
        if (!due) continue;
        looked++;
        try {
          await review(c.id, { reason: 'sweep', budget });
        } catch (error) {
          failed++;
          log(`client ${c.id}: ${error.message}`);
        }
      }
      if (items.length < 200) break;
    }
    if (full) lastFullPass = t;
    lastSweep = { at: new Date(t).toISOString(), looked, failed, providerCallsLeft: budget.left };
    return lastSweep;
  }

  /** A nudge from Fineract's webhook. The payload only names the customer; everything is read back from Fineract. */
  function onHook({ entity, action, body }) {
    const clientId = Number(body?.clientId ?? (String(entity).toUpperCase() === 'CLIENT' ? body?.resourceId : NaN));
    if (!Number.isSafeInteger(clientId) || clientId <= 0) return null;
    review(clientId, { reason: `fineract ${entity} ${action}` }).catch((error) => log(`client ${clientId}: ${error.message}`));
    return clientId;
  }

  // -------- transfers

  async function stateFor(clientId) {
    const state = store.customer(clientId);
    if (state?.screenedOnce && !state.closed) return state;
    try {
      return (await review(clientId, { reason: 'transfer' })) ?? state;
    } catch (error) {
      log(`client ${clientId}: ${error.message}`);
      return state;
    }
  }

  const optedOut = (controls, t) => !!controls.optedOutAt && (!controls.optedOutUntil || controls.optedOutUntil > t);

  /** The tier's limits, or the lower ones the customer chose for themself. */
  function effectiveLimits(clientId, state) {
    const tier = policy.tiers[state?.tier] ?? policy.tiers.Unverified;
    const controls = store.controls(clientId);
    const lower = (a, b) => (b ? Math.min(a, b) : a);
    return { controls, limits: { ...tier, perTransfer: lower(tier.perTransfer, controls.perTransfer), daily: lower(tier.daily, controls.daily) }, tierLimits: tier };
  }

  function limitsView(clientId, state) {
    const t = now();
    const { limits, controls } = effectiveLimits(clientId, state);
    const used = store.usedSince(clientId, dayStart(t)).kobo / 100;
    return {
      tier: state?.tier ?? 'Unverified',
      liveness: provider.liveness ? { perTransfer: policy.liveness.perTransfer, dailyTotal: policy.liveness.dailyTotal } : null,
      instantTransfers: !optedOut(controls, t),
      perTransfer: limits.perTransfer,
      daily: limits.daily,
      maxBalance: limits.maxBalance ?? null,
      usedToday: used,
      remainingToday: Math.max(0, limits.daily - used),
      newBeneficiary: { ...policy.newBeneficiary }
    };
  }

  /** Where a customer stands, for internet banking to show limits. */
  async function standing(clientId) {
    const state = await stateFor(clientId);
    const status = !state?.screenedOnce ? 'pending' : state.result === RESULTS.restricted ? 'restricted' : state.hold ? 'held' : 'ok';
    return { clientId, status, ...limitsView(clientId, state) };
  }

  /**
   * Checks one internet banking transfer. Returns { decision: 'allow', assessmentId, flags, limits } or
   * { decision: 'hold' | 'block' | 'verify', code, message } with a message the customer can act on.
   */
  async function assess({ clientId, kind, amount, toClientId = null, toAccountId = null, beneficiaryAddedAt = null, activatedAt = null, livenessId = null, livenessClientId = clientId, actor = null }) {
    const t = now();
    const amountKobo = Math.round(amount * 100);
    const refuse = (decision, code, message, extra = {}) => {
      store.audit(`transfer_${decision}`, { actor, clientId, detail: { code, amount, kind, toClientId } });
      return { decision, code, message, ...extra };
    };
    const state = await stateFor(clientId);
    if (state?.result === RESULTS.restricted) return refuse('block', 'RESTRICTED', 'Transfers from your account are restricted. Please visit your branch.');
    if (!state?.screenedOnce) return refuse('hold', 'NOT_SCREENED', "We're finishing a routine check on your account. Please try again in a few minutes.");
    if (state.hold) return refuse('hold', 'UNDER_REVIEW', 'We need to finish a routine check on your account before money can leave it. Please contact your branch.');
    if (kind === 'own') return { decision: 'allow', assessmentId: null, flags: [], limits: limitsView(clientId, state) };

    if (toClientId && toClientId !== clientId) {
      const other = await stateFor(toClientId);
      if (other?.result === RESULTS.restricted) return refuse('block', 'PAYEE_RESTRICTED', "This beneficiary's account can't receive transfers right now.");
      if (other?.hold || !other?.screenedOnce) return refuse('hold', 'PAYEE_UNDER_REVIEW', "We can't send money to this beneficiary right now. Please try again later or contact your branch.");
    }

    const { limits, controls } = effectiveLimits(clientId, state);
    if (kind !== 'bill' && optedOut(controls, t)) {
      return refuse('block', 'OPTED_OUT', 'You have switched off transfers to other people. Switch them back on in Profile, or visit your branch to send money.');
    }
    if (!limits.daily) {
      return refuse('block', 'KYC_REQUIRED', 'To send money to other people, we need your BVN or NIN. Please visit your branch with it. You can still move money between your own accounts.');
    }
    if (amount > limits.perTransfer) {
      return refuse('block', 'OVER_TRANSFER_LIMIT', `The most you can send in one transfer is ${naira(limits.perTransfer)} (${state.tier} account).`, { limits: limitsView(clientId, state) });
    }
    const used = store.usedSince(clientId, dayStart(t));
    if (used.kobo + amountKobo > limits.daily * 100) {
      const left = Math.max(0, limits.daily * 100 - used.kobo) / 100;
      return refuse('block', 'OVER_DAILY_LIMIT', left > 0
        ? `This would take you over your daily limit of ${naira(limits.daily)}. You can send up to ${naira(left)} more today.`
        : `You've reached your daily limit of ${naira(limits.daily)}. You can send more from midnight.`, { limits: limitsView(clientId, state) });
    }
    const fresh = policy.newActivation;
    if (fresh.hours && activatedAt && t - activatedAt < fresh.hours * 3_600_000 && store.usedSince(clientId, activatedAt).kobo + amountKobo > fresh.limit * 100) {
      return refuse('block', 'NEW_ACTIVATION_LIMIT', `For your safety you can send up to ${naira(fresh.limit)} in the first ${fresh.hours} hours after you set up your transfer PIN. Your full limit starts at ${lagosDateTime(activatedAt + fresh.hours * 3_600_000).slice(0, 16)}.`);
    }
    const nb = policy.newBeneficiary;
    if (beneficiaryAddedAt && t - beneficiaryAddedAt < nb.hours * 3_600_000 && toAccountId) {
      const sent = store.usedToAccountSince(clientId, toAccountId, beneficiaryAddedAt);
      if (sent + amountKobo > nb.limit * 100) {
        const left = Math.max(0, nb.limit * 100 - sent) / 100;
        const until = lagosDateTime(beneficiaryAddedAt + nb.hours * 3_600_000).slice(11, 16);
        return refuse('block', 'NEW_BENEFICIARY_LIMIT', `For your safety, a new beneficiary can receive up to ${naira(nb.limit)} in their first ${nb.hours} hours. ` +
          (left > 0 ? `You can send ${naira(left)} more to them now, or the rest after ${until}.` : `You can send more to them after ${until}.`));
      }
    }
    const recent = store.usedSince(clientId, t - policy.velocity.minutes * 60_000);
    if (recent.count >= policy.velocity.count) {
      if (t - (state.lastVelocityNoteAt ?? 0) > policy.velocity.minutes * 60_000) {
        await serial(clientId, () => store.saveCustomer(clientId, { ...store.customer(clientId), lastVelocityNoteAt: t }));
        store.openCase({
          kind: 'fraud', openKey: `velocity:${clientId}:${lagosDate(t)}`, clientId, dueAt: t + policy.strDueHours * 3_600_000,
          title: 'Unusual number of transfers', detail: { transfers: recent.count, minutes: policy.velocity.minutes, total: recent.kobo / 100 }
        });
        await note(clientId, `${recent.count} internet banking transfers in ${policy.velocity.minutes} minutes; new transfers are paused. Contact the customer if this looks unusual.`);
      }
      return refuse('hold', 'TOO_MANY_TRANSFERS', "You've made a lot of transfers in a short time, so we've paused new ones for a while. Please contact your branch if you need to send more now.");
    }

    if (needsLiveness(amountKobo, used.kobo) && !store.livenessCovers(livenessId, livenessClientId, amountKobo)) {
      return refuse('verify', 'LIVENESS_REQUIRED', 'For a payment this large we need a quick selfie to confirm it is you.');
    }

    const flags = [];
    const threshold = policy.reportingThreshold * 100;
    if (amountKobo >= threshold) flags.push('LARGE_TRANSACTION');
    else if (used.kobo < threshold && used.kobo + amountKobo >= threshold) flags.push('DAILY_TOTAL_OVER_THRESHOLD');
    if (state.result === RESULTS.edd) flags.push('PEP_CUSTOMER');
    if (needsLiveness(amountKobo, used.kobo)) {
      if (!store.useLiveness(livenessId)) return refuse('verify', 'LIVENESS_REQUIRED', 'Please take the selfie again.');
      flags.push('LIVENESS_CHECKED');
    }
    const assessmentId = randomUUID();
    store.reserve({ id: assessmentId, clientId, toClientId, toAccountId, amountKobo, flags, ttlMs: policy.reservationMinutes * 60_000 });
    store.audit('transfer_allowed', { actor, clientId, detail: { assessmentId, amount, toClientId, toAccountId, flags } });
    return { decision: 'allow', assessmentId, flags, limits: limitsView(clientId, state) };
  }

  // -------- face liveness

  const needsLiveness = (amountKobo, usedKobo) => !!provider.liveness && (amountKobo >= policy.liveness.perTransfer * 100 || usedKobo + amountKobo >= policy.liveness.dailyTotal * 100);

  /**
   * Checks a selfie: a live person, and the owner of the BVN or NIN. The picture goes to the provider and is
   * not kept. A pass gives an ID that covers one payment up to `amount`, for a few minutes.
   * For a new applicant (no clientId) the hub gives the numbers it has just looked up.
   */
  async function checkLiveness({ clientId = null, image, amount = 0, purpose = 'transfer', bvn = null, nin = null, actor = null }) {
    const t = now();
    const rules = policy.liveness;
    if (!provider.liveness || (rules.requireFaceMatch && !provider.matchFace)) return { passed: false, code: 'UNAVAILABLE', message: 'The face check is not available right now. Please visit your branch.' };
    if (clientId && store.livenessTries(clientId, t - DAY_MS) >= rules.maxFailures) {
      return { passed: false, code: 'TOO_MANY_TRIES', message: 'The face check failed too many times today. Please visit your branch, or try again tomorrow.' };
    }
    const ids = clientId ? await identifiersOf(clientId) : { bvn, nin };
    const type = ids.bvn ? 'bvn' : ids.nin ? 'nin' : null;
    if (!type) return { passed: false, code: 'NO_ID', message: 'We need your BVN or NIN on file first.' };
    let live;
    let face = null;
    try {
      live = await provider.liveness(image);
      const isLive = live.live !== false && (live.live === true || live.confidence >= rules.passMark);
      if (isLive && provider.matchFace) face = await provider.matchFace(type, ids[type], image);
      live = { ...live, passed: isLive };
    } catch (error) {
      if (!(error instanceof ProviderError)) throw error;
      log(`liveness check failed: ${error.message}`);
      store.audit('liveness_unavailable', { actor, clientId, detail: { purpose, why: error.message } });
      return { passed: false, code: 'UNAVAILABLE', message: "We couldn't run the face check just now. Please try again in a minute." };
    }
    const passed = live.passed && (face ? face.match : !rules.requireFaceMatch);
    const id = randomUUID();
    store.addLiveness({ id, clientId, purpose, amountKobo: Math.round(amount * 100), status: passed ? 'passed' : 'failed', provider: live.provider, ttlMs: rules.validMinutes * 60_000 });
    store.audit(passed ? 'liveness_passed' : 'liveness_failed', { actor, clientId, detail: { purpose, amount, live: live.confidence, faceMatch: face?.confidence ?? null, matchedAgainst: type.toUpperCase(), provider: live.provider ?? provider.name, faceProvider: face?.provider ?? null } });
    if (passed) return { passed: true, livenessId: id, validMinutes: rules.validMinutes };
    if (!live.passed) return { passed: false, code: 'NOT_LIVE', message: "We couldn't confirm a live face. Face a light, take off glasses or a cap, and try again." };
    if (clientId) {
      store.openCase({ kind: 'fraud', openKey: `face:${clientId}:${lagosDate(t)}`, clientId, dueAt: t + DAY_MS, title: 'Selfie did not match the BVN / NIN photo', detail: { purpose, amount, confidence: face?.confidence ?? null } });
    }
    return { passed: false, code: 'NO_MATCH', message: "This face doesn't match the photo on your BVN or NIN record. Try again in better light, or visit your branch." };
  }

  // -------- the customer's own limits and instant transfer opt-out (CBN circular PSP/DIR/PUB/CIR/001/001)

  function controlsView(clientId, state) {
    const { controls, tierLimits } = effectiveLimits(clientId, state);
    const out = optedOut(controls, now());
    return {
      instantTransfers: !out,
      optedOutUntil: out && controls.optedOutUntil ? new Date(controls.optedOutUntil).toISOString() : null,
      perTransfer: controls.perTransfer ?? null,
      daily: controls.daily ?? null,
      tier: state?.tier ?? 'Unverified',
      tierLimits: { perTransfer: tierLimits.perTransfer, daily: tierLimits.daily }
    };
  }
  const controlsOf = async (clientId) => controlsView(clientId, await stateFor(clientId));
  async function setControls(clientId, { instantTransfers, optOutDays = null, perTransfer, daily, actor = null }) {
    const state = await stateFor(clientId);
    const { controls, tierLimits } = effectiveLimits(clientId, state);
    const next = { ...controls };
    if (instantTransfers === false) Object.assign(next, { optedOutAt: now(), optedOutUntil: optOutDays ? now() + optOutDays * DAY_MS : null });
    if (instantTransfers === true) Object.assign(next, { optedOutAt: null, optedOutUntil: null });
    for (const [key, value] of [['perTransfer', perTransfer], ['daily', daily]]) {
      if (value === undefined) continue;
      if (value !== null && value > tierLimits[key]) return { ok: false, field: key, message: `The most you can choose is ${naira(tierLimits[key])}, the limit for your account level. Raise your level in Profile for more.` };
      next[key] = value;
    }
    if (next.perTransfer && next.daily && next.perTransfer > next.daily) return { ok: false, field: 'perTransfer', message: 'The limit for one transfer cannot be more than the daily limit.' };
    store.saveControls(clientId, next);
    store.audit('controls_changed', { actor, clientId, detail: { instantTransfers, optOutDays, perTransfer, daily } });
    return { ok: true, ...controlsView(clientId, state) };
  }

  // -------- identity lookups (account opening and staff onboarding)

  const age = (dob, t) => {
    if (!dob) return null;
    const [y, m, d] = dob.split('-').map(Number);
    const today = new Date(t + LAGOS_OFFSET_MS);
    let years = today.getUTCFullYear() - y;
    if (today.getUTCMonth() + 1 < m || (today.getUTCMonth() + 1 === m && today.getUTCDate() < d)) years--;
    return years;
  };

  /**
   * Looks up a BVN and / or NIN and says whether they belong to the same person. Returns the record's
   * names, date of birth, gender and phone so a form can be filled in from it. Answers are reused for
   * `identityMaxAgeDays` (each lookup is billed). Who asked and why goes in the audit log, never the numbers.
   */
  async function lookup({ bvn = null, nin = null, actor = null, purpose = 'onboarding', clientId = null }) {
    const t = now();
    const out = {};
    for (const [type, number] of [['bvn', bvn], ['nin', nin]]) {
      if (!number) {
        out[type] = { status: 'not_provided' };
        continue;
      }
      if (!/^\d{11}$/.test(number)) {
        out[type] = { status: 'invalid' };
        continue;
      }
      const key = store.idKey(type, number);
      let cached = store.identity(key);
      if (!cached || t - cached.checkedAt > policy.identityMaxAgeDays * DAY_MS) {
        try {
          const answer = await (type === 'bvn' ? provider.verifyBvn(number) : provider.verifyNin(number));
          store.saveIdentity(key, type, answer);
          cached = { answer, checkedAt: t };
        } catch (error) {
          if (!(error instanceof ProviderError)) throw error;
          log(`identity lookup (${type}) failed: ${error.message}`);
          out[type] = { status: 'unavailable' };
          continue;
        }
      }
      out[type] = { status: cached.answer.status, record: cached.answer };
    }
    const found = ['bvn', 'nin'].filter((x) => out[x].status === 'found' || out[x].status === 'watchlisted');
    let match = found.length === 2 ? 'match' : found.length === 1 ? 'single' : 'none';
    if (found.length === 2) {
      const [a, b] = [out.bvn.record, out.nin.record];
      const namesOk = namesAgree(a, b) && namesAgree(b, a);
      const dobOk = !a.dateOfBirth || !b.dateOfBirth || a.dateOfBirth === b.dateOfBirth;
      if (!namesOk || !dobOk) match = 'mismatch';
    }
    const first = found.length ? out[found[0]].record : null;
    const other = found.length === 2 ? out[found[1]].record : null;
    const person = first && match !== 'mismatch'
      ? {
          firstName: first.firstName,
          middleName: first.middleName ?? other?.middleName ?? null,
          lastName: first.lastName,
          dateOfBirth: first.dateOfBirth ?? other?.dateOfBirth ?? null,
          gender: first.gender ?? other?.gender ?? null,
          phone: first.phone ?? other?.phone ?? null,
          address: first.address ?? other?.address ?? null,
          age: age(first.dateOfBirth ?? other?.dateOfBirth ?? null, t)
        }
      : null;
    const watchlisted = found.some((x) => out[x].status === 'watchlisted' || out[x].record?.watchlisted);
    const message = (type) => {
      const label = IDENTIFIER_TYPES[type];
      return { invalid: `A ${label} has 11 digits.`, not_found: `We couldn't find this ${label}. Check the number.`, unavailable: `We couldn't check the ${label} just now. Try again in a minute.` }[out[type].status];
    };
    const problems = [
      ...['bvn', 'nin'].map((x) => message(x) && { field: x, message: message(x) }).filter(Boolean),
      ...(match === 'mismatch' ? [{ field: 'nin', message: 'This BVN and NIN belong to different people: the names or dates of birth on them differ.' }] : []),
      ...(watchlisted ? [{ field: found[0], message: 'This ID is on the NIBSS watch-list, so the account must be opened at a branch.' }] : [])
    ];
    const ok = found.length > 0 && match !== 'mismatch' && !watchlisted && !problems.some((p) => p.field && out[p.field].status !== 'not_provided' && ['invalid', 'not_found', 'unavailable'].includes(out[p.field].status));
    const tierOnOpening = !ok ? null : found.length === 2 ? 'Tier 1 (BVN and NIN verified: add an ID document and your address for Tier 2)' : 'Tier 1';
    store.audit('identity_lookup', {
      actor,
      clientId,
      detail: { purpose, bvn: bvn ? `•••${String(bvn).slice(-4)}` : null, nin: nin ? `•••${String(nin).slice(-4)}` : null, bvnStatus: out.bvn.status, ninStatus: out.nin.status, match, provider: provider.name }
    });
    return {
      ok,
      match,
      bvn: { status: out.bvn.status },
      nin: { status: out.nin.status },
      verified: found,
      person,
      problems,
      tierOnOpening,
      provider: `${provider.name}${provider.mode === 'sandbox' ? ' (sandbox)' : provider.mode === 'simulator' ? ' (simulator: fictional records)' : ''}`
    };
  }

  /** The transfer went through: it now counts towards limits for good. Flagged ones are noted for compliance. */
  async function confirm(assessmentId, { reference = null, actor = null } = {}) {
    const row = store.confirm(assessmentId, reference);
    if (!row) return { ok: false };
    const flags = JSON.parse(row.flags);
    store.audit('transfer_sent', { actor, clientId: row.client_id, detail: { assessmentId, reference, amount: row.amount_kobo / 100, flags } });
    const reportable = flags.filter((f) => f !== 'LIVENESS_CHECKED');
    if (reportable.length) {
      if (reportable.some((f) => f !== 'PEP_CUSTOMER')) {
        store.openCase({
          kind: 'transaction', openKey: `ctr:${row.client_id}:${lagosDate(row.created_at)}`, clientId: row.client_id, dueAt: now() + policy.ctrDueDays * DAY_MS,
          title: 'Large transfer: check whether a currency transaction report is due', detail: { reference, amount: row.amount_kobo / 100, flags: reportable }
        });
      }
      const why = {
        LARGE_TRANSACTION: `at or above the ${naira(policy.reportingThreshold)} reporting threshold`,
        DAILY_TOTAL_OVER_THRESHOLD: `takes today's internet banking total past ${naira(policy.reportingThreshold)}`,
        PEP_CUSTOMER: 'customer is a PEP under enhanced due diligence'
      };
      await note(row.client_id, `internet banking transfer of ${naira(row.amount_kobo / 100)} (reference ${reference ?? 'n/a'}): ${reportable.map((f) => why[f] ?? f).join('; ')}. Check whether a report to the NFIU is due.`);
    }
    return { ok: true };
  }

  function release(assessmentId, { actor = null } = {}) {
    const released = store.release(assessmentId);
    if (released) store.audit('transfer_released', { actor, detail: { assessmentId } });
    return { ok: released };
  }

  return { review, sweep, onHook, standing, assess, confirm, release, lookup, checkLiveness, controlsOf, setControls, policy, status: () => ({ provider: provider.name, mode: provider.mode, health: provider.health?.() ?? [], lastSweep }) };
}
