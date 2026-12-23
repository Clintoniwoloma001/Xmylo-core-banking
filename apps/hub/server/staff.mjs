// The staff console's side of the hub: identity lookups, payments and reconciliation, credit decisions, and a
// guarded way through to the compliance service. Each call carries the staff member's own Keycloak token. The
// token says who they are; Fineract says what they may do, so a role changed there takes effect here too.
import { createHash } from 'node:crypto';
import { CoreError, createCore } from '../../compliance/server/core.mjs';
import { ClientError, invalid } from './errors.mjs';
import { csv, parseCsv, reconcile } from './reconcile.mjs';

/** What Fineract allows this staff member, asked with their own token and kept for 30 seconds. */
export function createStaffAccess({ fineract, coreFor = (tenant, token) => createCore({ ...fineract, tenant, token: async () => token, keepAlive: false }), now = () => Date.now() }) {
  const held = new Map();
  return async function access(tenant, authorization) {
    const token = String(authorization ?? '').replace(/^Bearer /, '');
    const key = createHash('sha256').update(`${tenant}\u001f${token}`).digest('hex');
    const kept = held.get(key);
    if (kept && kept.until > now()) return kept.value;
    let value;
    try {
      const core = coreFor(tenant, token);
      const details = await core.get('userdetails');
      // With Keycloak sign-in, Fineract's own "permissions" here are only the token's scopes. What the person may do is
      // in their roles, read with their own token (so every staff role needs READ_ROLE, as the console does too).
      const roles = (details?.roles ?? []).filter((r) => !r.disabled);
      const granted = await Promise.all(roles.map((r) => core.get(`roles/${Number(r.id)}/permissions`)));
      value = withRoles(details, roles, new Set(granted.flatMap((g) => (g?.permissionUsageData ?? []).filter((p) => p.selected === true).map((p) => p.code))));
    } catch (error) {
      if (error instanceof CoreError && [401, 403].includes(error.status)) throw new ClientError(error.status, 'Your sign-in has no access to the bank. Sign in again.', { code: 'NO_ACCESS' });
      throw error;
    }
    for (const [k, v] of held) if (v.until <= now()) held.delete(k);
    held.set(key, { until: now() + 30_000, value });
    return value;
  };
  function withRoles(details, roles, permissions) {
    return {
      userId: details?.userId ?? null,
      officeId: Number(details?.officeId) || null,
      roles: roles.map((r) => r.name).filter(Boolean),
      /** Holds one of these, or is a super user. Read-only super users can look but not act. */
      can: (...names) => permissions.has('ALL_FUNCTIONS') || names.some((n) => permissions.has(n) || (n.startsWith('READ_') && permissions.has('ALL_FUNCTIONS_READ')))
    };
  }
}

const REVIEW = ['CREATE_xmylo_compliance_review', 'UPDATE_xmylo_compliance_review'];
const day = (v, name) => {
  if (!/^\d{4}-\d{2}-\d{2}$/.test(v ?? '') || Number.isNaN(Date.parse(v))) throw invalid(`Choose the ${name} date.`, name);
  return Date.parse(`${v}T00:00:00+01:00`); // the bank's day is Lagos time
};

export const MAX_STAFF_BODY = 24 * 1024 * 1024;

/** @param {{ bank: object, method: string, path: string, query: URLSearchParams, body: object | null, who: string, access: object }} q  path is what follows /staff/ */
export async function staffRequest({ bank, method, path, query, body, who, access }) {
  const need = (...permissions) => {
    if (!access.can(...permissions)) throw new ClientError(403, 'Your role does not allow this.', { code: 'NOT_ALLOWED' });
  };
  const is = (m, pattern) => (method === m ? new RegExp(`^${pattern}$`).exec(path) : null);
  let m;

  if (is('GET', 'me')) {
    return { user: who, roles: access.roles, compliance: access.can('READ_xmylo_compliance_review'), complianceOfficer: access.can(...REVIEW), payments: access.can('READ_JOURNALENTRY', 'READ_AUDIT'), credit: access.can('READ_LOAN'), creditCheck: access.can('CREATE_LOAN'), creditOverride: access.can('APPROVE_LOAN'), scheduledReports: access.can('READ_REPORTMAILINGJOB'), manageReports: access.can('CREATE_REPORTMAILINGJOB', 'UPDATE_REPORTMAILINGJOB') };
  }
  if (is('POST', 'identity/lookup')) {
    need('CREATE_CLIENT', 'CREATE_CLIENTIDENTIFIER');
    for (const type of ['bvn', 'nin']) {
      const existing = /^\d{11}$/.test(body?.[type] ?? '') ? await bank.onboarding.existingCustomer(body[type]) : null;
      if (existing) return { ok: false, existing, person: null, problems: [{ field: type, message: `This ${type.toUpperCase()} already belongs to a customer.` }] };
    }
    return bank.compliance.lookup({ bvn: body?.bvn || null, nin: body?.nin || null, purpose: 'staff_onboarding', actor: who });
  }

  // ---- compliance: anyone who may see a review may look; only officers change anything
  if (path.startsWith('compliance/')) {
    const rest = path.slice('compliance/'.length);
    if (!/^[a-z0-9/]+$/.test(rest)) throw new ClientError(404, 'Not found.');
    if (method === 'GET' && !/^audit/.test(rest)) need('READ_xmylo_compliance_review');
    else if (method === 'GET') need(...REVIEW, 'READ_AUDIT');
    else need(...REVIEW);
    if (rest === 'audit/verify' && method === 'GET') return bank.compliance.verifyAudit();
    const text = query.toString();
    return bank.compliance.staff(method, `${rest}${text ? `?${text}` : ''}`, method === 'GET' ? undefined : { ...body, actor: who });
  }

  // ---- payments and settlement
  if (is('GET', 'payments')) {
    need('READ_JOURNALENTRY', 'READ_AUDIT');
    if (!query.get('from')) return { payments: bank.store.paymentsNeedingReview().map(bank.payments.staffView) };
    const list = bank.store.paymentsBetween(day(query.get('from'), 'from'), day(query.get('to'), 'to') + 86_400_000);
    return { payments: list.map(bank.payments.staffView), summary: summarise(list), rails: bank.router.rails() };
  }
  if (is('GET', 'payments/export')) {
    need('READ_JOURNALENTRY', 'READ_AUDIT');
    const list = bank.store.paymentsBetween(day(query.get('from'), 'from'), day(query.get('to'), 'to') + 86_400_000);
    return {
      fileName: `payments-${query.get('from')}-to-${query.get('to')}.csv`,
      csv: csv(['Reference', 'Date (UTC)', 'Kind', 'Provider', 'Provider reference', 'Amount (NGN)', 'Fee (NGN)', 'Status', 'To'], list.map((p) => [p.id, new Date(p.createdAt).toISOString(), p.kind, p.provider, p.providerRef, p.amount, p.fee, p.status, p.detail?.accountName ?? p.detail?.billerName ?? '']))
    };
  }
  if (is('POST', 'payments/reconcile')) {
    need('READ_JOURNALENTRY', 'READ_AUDIT');
    const list = bank.store.paymentsBetween(day(body?.from, 'from'), day(body?.to, 'to') + 86_400_000).filter((p) => !body?.provider || p.provider === body.provider);
    const result = reconcile(list, parseCsv(String(body?.csv ?? '')));
    bank.store.audit('settlement_reconciled', { actor: who, detail: { from: body.from, to: body.to, provider: body?.provider ?? null, ...result.summary } });
    return result;
  }

  if ((m = is('POST', 'payments/(XMY\\d+)/resolve'))) {
    need('UNDOTRANSACTION_SAVINGSACCOUNT', 'REVERSETRANSACTION_SAVINGSACCOUNT');
    return bank.payments.resolve(m[1], { outcome: body?.outcome, reason: body?.reason, actor: who });
  }

  // ---- scheduled reports (core banking's own "report mailing job" permissions decide who may use them)
  if (path === 'reports' || path.startsWith('reports/')) {
    const as = { actor: who, access };
    if (is('GET', 'reports')) {
      need('READ_REPORTMAILINGJOB');
      return bank.reports.overview(access);
    }
    if ((m = is('GET', 'reports/runs/([0-9a-f-]{36})/(\\d{1,2})'))) {
      need('READ_REPORTMAILINGJOB');
      return bank.reports.file(m[1], Number(m[2]), as);
    }
    need('CREATE_REPORTMAILINGJOB', 'UPDATE_REPORTMAILINGJOB');
    if (is('POST', 'reports/schedules')) return bank.reports.save(null, body ?? {}, as);
    if ((m = is('POST', 'reports/schedules/([0-9a-f-]{36})'))) return bank.reports.save(m[1], body ?? {}, as);
    if ((m = is('POST', 'reports/schedules/([0-9a-f-]{36})/delete'))) {
      need('DELETE_REPORTMAILINGJOB');
      return bank.reports.remove(m[1], as);
    }
    if ((m = is('POST', 'reports/schedules/([0-9a-f-]{36})/run'))) return bank.reports.runNow(m[1], { from: body?.from, to: body?.to, email: body?.email === true }, as);
    if ((m = is('POST', 'reports/runs/([0-9a-f-]{36})/retry'))) return bank.reports.retry(m[1], as);
    if (is('POST', 'reports/test-email')) return bank.reports.testEmail(String(body?.to ?? '').trim(), as);
    throw new ClientError(404, 'Not found.');
  }

  // ---- credit decisions
  if (is('GET', 'credit')) {
    need('READ_LOAN');
    const clientId = Number(query.get('clientId')) || null;
    const loanId = Number(query.get('loanId')) || null;
    return { decisions: bank.origination.list({ clientId, loanId, status: query.get('status') || null }).map(({ report, ...d }) => ({ ...d, bureau: report ? { provider: report.provider, bureaus: report.bureaus, noHistory: !!report.noHistory } : null })) };
  }
  if ((m = is('GET', 'credit/([0-9a-f-]{36})'))) {
    need('READ_LOAN');
    const d = bank.origination.get(m[1]);
    if (!d) throw new ClientError(404, 'No such credit decision.');
    return d;
  }
  if ((m = is('POST', 'credit/loans/(\\d+)'))) {
    need('CREATE_LOAN');
    return bank.origination.assessLoan(Number(m[1]), { monthlyIncome: body?.monthlyIncome, consent: body?.consent, actor: who });
  }
  if ((m = is('POST', 'credit/([0-9a-f-]{36})/override'))) {
    need('APPROVE_LOAN');
    return bank.origination.override(m[1], { decision: body?.decision, reason: body?.reason, actor: who, roles: access.roles });
  }
  throw new ClientError(404, 'Not found.');
}

function summarise(list) {
  const by = {};
  for (const p of list) {
    const k = p.provider ?? 'none';
    const row = (by[k] ??= { provider: k, count: 0, amount: 0, fees: 0, successful: 0, successfulAmount: 0, pending: 0, failed: 0, needsReview: 0 });
    row.count++;
    row.amount += p.amount;
    if (p.status === 'successful') {
      row.successful++;
      row.successfulAmount += p.amount;
      row.fees += p.fee;
    } else if (p.status === 'needs_review') row.needsReview++;
    else if (['failed', 'reversed'].includes(p.status)) row.failed++;
    else row.pending++;
  }
  return Object.values(by).map((r) => ({ ...r, amount: Math.round(r.amount * 100) / 100, successfulAmount: Math.round(r.successfulAmount * 100) / 100, fees: Math.round(r.fees * 100) / 100, successRate: r.successful + r.failed ? Math.round((r.successful / (r.successful + r.failed)) * 1000) / 10 : null }));
}
