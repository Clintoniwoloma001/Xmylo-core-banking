// Loan origination: consent, credit bureau, affordability, a scorecard and a decision with reasons.
//   approve: inside policy. The loan still follows Fineract's approval step, with the recommendation beside it.
//   refer:   a loan officer decides; so does any case the bureau could not answer.
//   decline: outside policy, with a reason the customer can act on.
// The decision is saved on the hub, on the loan (datatable xmylo_credit_decision) and in the audit log. An officer
// can override it up to their authority limit, with a written reason; nobody overrides their own application entry.
import { CoreError } from '../../compliance/server/core.mjs';
import { ClientError, invalid } from './errors.mjs';
import { BureauError } from './credit-bureau.mjs';
import { HUB_TABLES } from './schema.mjs';

export const DEFAULT_CREDIT_POLICY = {
  version: '2026-12',
  minAge: 18,
  maxAgeAtMaturity: 65,
  maxDebtToIncome: 40, // % of monthly income that may go to all loan repayments, this one included
  maxActiveLoans: 4, // elsewhere; more is referred
  maxDaysInArrears: 90, // over this, or any lost facility, is declined
  approveScore: 65,
  referScore: 45,
  noHistoryMax: 100_000, // the most a first-time borrower can get without an officer
  reportMaxAgeDays: 30, // reuse a bureau report this long (each one is billed)
  // The most each Fineract role may override, by loan amount.
  authority: { 'Super user': 5_000_000, 'Branch Manager': 1_000_000, 'Loan Officer': 0 }
};

const REASONS = {
  ID: ['Your BVN is not verified yet.', 'Add your BVN under Profile, then apply again.'],
  RESTRICTED: ['We cannot offer credit on this account right now.', 'Please contact your branch.'],
  AGE: ['Your age is outside the range for this loan.', 'A shorter loan may be possible.'],
  DEFAULT: ['A credit bureau shows a loan more than 90 days overdue.', 'Clear it and ask the lender to update the bureau. You can dispute a wrong entry with the bureau or with us.'],
  OVERDUE: ['A credit bureau shows overdue payments on another loan.', 'Bringing them up to date will help.'],
  DTI: ['Repayments would take too much of your monthly income.', 'Try a smaller amount or a longer period.'],
  MANY_LOANS: ['You have several active loans with other lenders.', 'Closing one or more will help.'],
  NO_HISTORY: ['There is no credit history for you yet.', 'Start with a smaller loan to build one.'],
  NO_BUREAU: ['We could not get your credit report just now.', 'A loan officer will look at your application.'],
  NO_INCOME: ['We need your monthly income to decide.', 'Tell us your income, or bring proof of it to a branch.'],
  SCORE: ['Your overall credit score is below what we need for this loan.', 'A smaller amount may be approved.'],
  SCREENING: ['We need to finish a routine check first.', 'A loan officer will contact you.']
};
const explain = (code) => ({ code, message: REASONS[code][0], advice: REASONS[code][1] });
const round = (n) => Math.round(n * 100) / 100;
const ageOn = (dob, date) => {
  if (!dob) return null;
  const years = date.getUTCFullYear() - Number(dob.slice(0, 4));
  return date.toISOString().slice(5, 10) < dob.slice(5) ? years - 1 : years;
};

/** The decision itself: no calls, so every rule can be tested and explained. */
export function decide({ report, standing, age, principal, months, instalment, monthlyIncome, relationshipMonths = 0, averageBalance = 0 }, policy = DEFAULT_CREDIT_POLICY) {
  const decline = [];
  const refer = [];
  if (standing.tier === 'Unverified') decline.push('ID');
  if (standing.status === 'restricted') decline.push('RESTRICTED');
  else if (standing.status !== 'ok') refer.push('SCREENING');
  if (age !== null && (age < policy.minAge || age + months / 12 > policy.maxAgeAtMaturity)) decline.push('AGE');

  const parts = [];
  const add = (label, points, max) => parts.push({ label, points: Math.round(Math.max(0, Math.min(max, points))), max });
  if (!report) {
    refer.push('NO_BUREAU');
    add('Credit bureau record', 0, 40);
  } else if (report.noHistory) {
    if (principal > policy.noHistoryMax) refer.push('NO_HISTORY');
    add('Credit bureau record', 20, 40);
  } else {
    const days = report.maxDaysInArrears ?? 0;
    const lost = report.facilities.some((f) => /lost|write|doubtful|non.?perform/i.test(f.performance ?? '') && (f.outstanding ?? 0) > 0);
    if (days > policy.maxDaysInArrears || lost) decline.push('DEFAULT');
    else if ((report.overdue ?? 0) > 0 || (report.delinquent ?? 0) > 0) refer.push('OVERDUE');
    if ((report.activeLoans ?? 0) > policy.maxActiveLoans) refer.push('MANY_LOANS');
    add('Credit bureau record', 40 - days / 3 - 10 * (report.delinquent ?? 0) - 3 * Math.max(0, (report.activeLoans ?? 0) - 1), 40);
  }
  const debts = report?.monthlyInstalments ?? 0;
  const dti = monthlyIncome > 0 ? round(((debts + instalment) / monthlyIncome) * 100) : null;
  if (dti === null) refer.push('NO_INCOME');
  else if (dti > policy.maxDebtToIncome) decline.push('DTI');
  add('Affordability', dti === null ? 0 : 35 * (1 - dti / 100) * (dti > policy.maxDebtToIncome ? 0.3 : 1), 35);
  add('Time with the bank', (relationshipMonths / 12) * 10 + 3, 10);
  add('Savings with the bank', instalment > 0 ? (averageBalance / instalment) * 5 + 2 : 0, 10);
  add('KYC level', { 'Tier 1': 2, 'Tier 2': 4, 'Tier 3': 5 }[standing.tier] ?? 0, 5);
  const score = parts.reduce((sum, p) => sum + p.points, 0);
  if (score < policy.referScore && !decline.length && !refer.includes('NO_BUREAU') && dti !== null) decline.push('SCORE');
  else if (score < policy.approveScore && !decline.length && !refer.length) refer.push('SCORE');
  const decision = decline.length ? 'decline' : refer.length ? 'refer' : 'approve';
  const grade = score >= 80 ? 'A' : score >= 65 ? 'B' : score >= 45 ? 'C' : 'D';
  return { decision, score, grade, debtToIncome: dti, monthlyDebts: debts, reasons: (decline.length ? decline : refer).map(explain), scorecard: parts, policy: policy.version };
}

/**
 * @param {{ core: object, compliance: object, bureaus: ReturnType<typeof import('./credit-bureau.mjs').createBureaus>, store: object,
 *           policy?: Partial<typeof DEFAULT_CREDIT_POLICY>, log?: (l: string) => void, now?: () => number }} deps
 */
export function createOrigination({ core, compliance, bureaus, store, policy: overrides = {}, log = () => {}, now = () => Date.now() }) {
  const policy = { ...DEFAULT_CREDIT_POLICY, ...overrides, authority: { ...DEFAULT_CREDIT_POLICY.authority, ...(overrides.authority ?? {}) } };

  const bvnOf = async (clientId) => (await core.get(`clients/${clientId}/identifiers`) ?? []).find((i) => String(i.documentType?.name).toUpperCase() === 'BVN' && !/inactive/i.test(String(i.status ?? '')))?.documentKey ?? null;

  async function bureauReport(clientId, { consent, actor, fresh = false }) {
    if (consent !== true) throw invalid("The customer's consent is needed before a credit bureau is asked.", 'consent');
    const kept = store.creditReport(clientId);
    if (!fresh && kept && now() - kept.at < policy.reportMaxAgeDays * 86_400_000) return { ...kept.report, at: new Date(kept.at).toISOString(), reused: true };
    const bvn = await bvnOf(clientId);
    if (!bvn) throw new ClientError(422, 'A BVN is needed for a credit bureau check.', { code: 'BVN_REQUIRED' });
    const report = await bureaus.report(bvn);
    store.saveCreditReport(clientId, report);
    store.audit('credit_report', { actor, clientId, detail: { provider: report.provider, bureaus: report.bureaus, consent: true } });
    await compliance.event('credit_report_requested', { actor, clientId, detail: { provider: report.provider, consent: true } }).catch(() => {});
    return { ...report, at: new Date(now()).toISOString(), reused: false };
  }

  async function assess({ clientId, principal, months, instalment, monthlyIncome, consent, actor }) {
    for (const [v, field, label] of [[principal, 'principal', 'the loan amount'], [months, 'months', 'the loan period'], [instalment, 'instalment', 'the repayment']]) if (!(Number(v) > 0)) throw invalid(`Enter ${label}.`, field);
    if (consent !== true) throw invalid('Please agree to a credit bureau check.', 'consent');
    const [client, standing, accounts] = await Promise.all([core.get(`clients/${clientId}`), compliance.standing(clientId), core.get(`clients/${clientId}/accounts`)]);
    let report = null;
    try {
      report = await bureauReport(clientId, { consent, actor });
    } catch (error) {
      if (!(error instanceof BureauError) && !(error instanceof ClientError && error.code === 'BVN_REQUIRED')) throw error;
      log(`credit report for client ${clientId}: ${error.message}`);
    }
    const iso = (d) => (Array.isArray(d) ? d.map((n, i) => String(n).padStart(i ? 2 : 4, '0')).join('-') : null);
    const joined = iso(client.activationDate);
    const today = new Date(now());
    const facts = {
      report, standing, age: ageOn(iso(client.dateOfBirth), today), principal: Number(principal), months: Number(months), instalment: Number(instalment), monthlyIncome: Number(monthlyIncome) || 0,
      relationshipMonths: joined ? Math.max(0, (today.getTime() - Date.parse(joined)) / 2_629_800_000) : 0,
      averageBalance: (accounts?.savingsAccounts ?? []).filter((a) => a.status?.active).reduce((sum, a) => sum + Number(a.accountBalance ?? 0), 0)
    };
    const result = decide(facts, policy);
    const id = store.createCreditDecision({ clientId, status: result.decision, data: { ...result, principal: facts.principal, months: facts.months, instalment: facts.instalment, monthlyIncome: facts.monthlyIncome, report: report && { ...report }, consentAt: now(), actor } });
    store.audit('credit_decision', { actor, clientId, detail: { id, decision: result.decision, score: result.score, reasons: result.reasons.map((r) => r.code), policy: result.policy } });
    return { id, ...result, bureau: report ? { provider: report.provider, bureaus: report.bureaus, noHistory: !!report.noHistory, at: report.at } : null };
  }

  /** For staff: checks a loan already applied for in the core, from the loan's own figures, and shows the result on it. */
  async function assessLoan(loanId, { monthlyIncome, consent, actor }) {
    const loan = await core.get(`loans/${loanId}?associations=repaymentSchedule`);
    if (!loan?.clientId) throw new ClientError(422, 'Only loans to individual customers can be checked here.');
    if (!loan.status?.pendingApproval) throw new ClientError(409, 'This loan is already past approval.', { code: 'NOT_PENDING' });
    const periods = (loan.repaymentSchedule?.periods ?? []).filter((p) => p.period);
    const total = periods.reduce((sum, p) => sum + Number(p.totalDueForPeriod ?? p.totalOriginalDueForPeriod ?? 0), 0);
    const every = Number(loan.termFrequency ?? 0) * ({ days: 12 / 365, weeks: 12 / 52, months: 1, years: 12 }[String(loan.termPeriodFrequencyType?.value).toLowerCase()] ?? 1);
    const months = Math.max(1, Math.round(every || periods.length || 1));
    const earlier = store.creditDecisionOfLoan(loanId);
    const result = await assess({ clientId: loan.clientId, principal: Number(loan.principal ?? loan.proposedPrincipal), months, instalment: round(total / months), monthlyIncome, consent, actor });
    if (earlier) store.detachCreditDecision(earlier.id); // the new check replaces it; the old one stays on record
    await attach({ decisionId: result.id, loanId, clientId: loan.clientId });
    return { ...result, loanId };
  }

  /** Ties a decision to the loan it was for, and shows it on the loan in the staff console. */
  async function attach({ decisionId, loanId, clientId }) {
    const d = store.creditDecision(decisionId);
    if (!d || d.clientId !== clientId) throw new ClientError(404, 'No such credit decision.');
    if (d.loanId) throw new ClientError(409, 'This credit decision is already used on another loan.', { code: 'DECISION_USED' });
    const loan = await core.get(`loans/${loanId}`);
    if (loan.clientId !== clientId) throw new ClientError(404, 'No such loan.');
    if (Number(loan.principal ?? loan.proposedPrincipal) > d.principal + 0.01) throw new ClientError(409, 'The loan is larger than the amount that was assessed.', { code: 'AMOUNT_CHANGED' });
    store.updateCreditDecision(decisionId, { loanId });
    await show(loanId, store.creditDecision(decisionId));
    return { ok: true };
  }

  async function show(loanId, d) {
    const body = {
      locale: 'en', dateFormat: 'yyyy-MM-dd', dateTimeFormat: 'yyyy-MM-dd HH:mm:ss',
      decision: { approve: 'Approve', refer: 'Refer to an officer', decline: 'Decline' }[d.status], score: d.score, grade: d.grade,
      debt_to_income: d.debtToIncome === null ? null : String(d.debtToIncome), bureau: d.report ? (d.report.noHistory ? `${d.report.provider}: no credit history` : `${d.report.provider}: ${d.report.bureaus.join(', ')}`).slice(0, 100) : 'Not available',
      reasons: d.reasons.map((r) => r.message).join('\n') || 'Within policy', override_note: d.override ? `${d.override.by}: ${d.override.reason}` : null,
      policy_version: d.policy, decided_at: new Date(now() + 3_600_000).toISOString().slice(0, 19).replace('T', ' ')
    };
    const path = `datatables/${HUB_TABLES.credit.name}/${loanId}`;
    try {
      await core.post(path, body);
    } catch (error) {
      if (!(error instanceof CoreError)) throw error;
      await core.put(path, body).catch((e) => log(`credit decision not shown on loan ${loanId}: ${e.message}`));
    }
  }

  async function override(id, { decision, reason, actor, roles }) {
    const d = store.creditDecision(id);
    if (!d) throw new ClientError(404, 'No such credit decision.');
    if (!['approve', 'decline'].includes(decision)) throw invalid('Choose approve or decline.', 'decision');
    if (String(reason ?? '').trim().length < 15) throw invalid('Give the reason for the override (at least 15 characters).', 'reason');
    if (d.actor === actor) throw new ClientError(403, 'Someone other than the person who ran the check must override it.', { code: 'MAKER_CHECKER' });
    const limit = Math.max(0, ...roles.map((r) => policy.authority[r] ?? 0));
    if (decision === 'approve' && d.principal > limit) throw new ClientError(403, `This is above your approval limit of ₦${limit.toLocaleString('en-NG')}. Ask someone with a higher limit.`, { code: 'OVER_AUTHORITY' });
    if (d.reasons.some((r) => ['ID', 'RESTRICTED'].includes(r.code)) && decision === 'approve') throw new ClientError(403, 'A compliance or identity problem cannot be overridden. It must be resolved first.', { code: 'NOT_OVERRIDABLE' });
    const next = store.updateCreditDecision(id, { status: decision, data: { override: { from: d.status, to: decision, by: actor, reason: String(reason).trim().slice(0, 1000), at: now() } } });
    store.audit('credit_override', { actor, clientId: d.clientId, detail: { id, from: d.status, to: decision, reason: String(reason).trim().slice(0, 300) } });
    if (d.loanId) await show(d.loanId, next);
    return next;
  }

  return { assess, assessLoan, attach, override, bureauReport, list: (q) => store.creditDecisions(q), get: (id) => store.creditDecision(id), policy };
}
