// The staff console's Compliance section. The hub has already checked the staff member's sign-in and their
// Fineract permissions before calling these, and passes who they are in `actor`.
import { LIST_KINDS, SOURCES } from './watchlists.mjs';
import { RESULTS } from './schema.mjs';
import { ProviderError } from './providers.mjs';

const STATUSES = ['open', 'investigating', 'escalated', 'closed'];
const REPORTS = { STR: 'Suspicious transaction report', CTR: 'Currency transaction report' };
const csvCell = (v) => {
  const s = v === null || v === undefined ? '' : typeof v === 'object' ? JSON.stringify(v) : String(v);
  // A leading = + - @ would run as a formula in a spreadsheet.
  return `"${(/^[=+\-@\t\r]/.test(s) ? `'${s}` : s).replace(/"/g, '""')}"`;
};
export const toCsv = (columns, rows) => [columns.map(csvCell).join(','), ...rows.map((r) => r.map(csvCell).join(','))].join('\r\n');

export function registerStaffRoutes({ route, HttpError, positiveId, optionalId, maxListBody }) {
  const need = (value, message) => {
    if (!value) throw new HttpError(400, message);
    return value;
  };
  const text = (v, max) => (typeof v === 'string' ? v.trim().slice(0, max) : '');
  const actorOf = (body) => need(text(body?.actor, 100), 'actor is missing.');
  const attempt = async (fn) => {
    try {
      return await fn();
    } catch (error) {
      if (error instanceof HttpError) throw error;
      throw new HttpError(error instanceof ProviderError ? 502 : 422, error.message);
    }
  };

  route('GET', '/internal/staff/overview', ({ bank }) => {
    const customers = bank.store.customers().filter((c) => !c.closed);
    const count = (key) => customers.reduce((all, c) => ({ ...all, [c[key] ?? 'Unknown']: (all[c[key] ?? 'Unknown'] ?? 0) + 1 }), {});
    const reports = bank.store.reports();
    const { health, mode, lastSweep } = bank.engine.status();
    return {
      customers: customers.length, byResult: count('result'), byTier: count('tier'),
      cases: bank.store.caseCounts(), casesOverdue: bank.store.cases({ status: 'active' }).filter((c) => c.overdue).length,
      reports: { draft: reports.filter((r) => r.status === 'draft').length, approved: reports.filter((r) => r.status === 'approved').length, filed: reports.filter((r) => r.status === 'filed').length, overdue: reports.filter((r) => r.overdue).length },
      watchlists: bank.watchlists?.list() ?? [], providers: health, mode, lastSweep
    };
  });

  route('GET', '/internal/staff/customers', ({ bank, query }) => {
    const wanted = query.get('result');
    if (wanted && !Object.values(RESULTS).includes(wanted)) throw new HttpError(400, 'Unknown result.');
    const rank = [RESULTS.review, RESULTS.restricted, RESULTS.edd, RESULTS.failed, RESULTS.waiting];
    const at = (r) => (rank.includes(r) ? rank.indexOf(r) : rank.length);
    const rows = bank.store.customers().filter((c) => !c.closed && (!wanted || c.result === wanted)).sort((a, b) => at(a.result) - at(b.result) || a.clientId - b.clientId);
    return {
      total: rows.length,
      customers: rows.slice(0, 500).map((c) => ({ clientId: c.clientId, name: c.name ?? null, result: c.result, tier: c.tier, hits: c.hits ?? null, bvn: c.identity?.bvn?.outcome, nin: c.identity?.nin?.outcome, screenedBy: c.screening?.provider ?? null, screenedAt: c.screenedAt ? new Date(c.screenedAt).toISOString() : null }))
    };
  });

  /** A one-off check of anyone: a beneficial owner, a supplier, a new hire. */
  route('POST', '/internal/staff/screen', ({ bank, body }) => attempt(async () => {
    const person = { firstName: need(text(body?.firstName, 60), 'Enter the first name.'), middleName: text(body?.middleName, 60) || null, lastName: need(text(body?.lastName, 60), 'Enter the last name.'), dateOfBirth: /^\d{4}-\d{2}-\d{2}$/.test(body?.dateOfBirth ?? '') ? body.dateOfBirth : null, gender: null };
    const answer = await (bank.watchlists ?? bank.engine).screen(person);
    bank.store.audit('screened_by_hand', { actor: actorOf(body), detail: { person: `${person.firstName} ${person.lastName}`, sanctions: answer.sanctions.length, pep: answer.pep.length, adverseMedia: answer.adverseMedia.length, provider: answer.provider, reference: answer.reference } });
    return { ...answer, threshold: bank.engine.policy.matchThreshold };
  }));

  // ---- lists
  route('GET', '/internal/staff/watchlists', ({ bank }) => ({ lists: bank.watchlists.list(), kinds: LIST_KINDS, sources: Object.entries(SOURCES).map(([key, s]) => ({ key, name: s.name })) }));
  route('POST', '/internal/staff/watchlists', ({ bank, body }) => attempt(() => {
    const r = bank.watchlists.upload({ name: body?.name, kind: body?.kind, csv: typeof body?.csv === 'string' ? body.csv : '', actor: actorOf(body) });
    bank.store.screenEveryoneAgain();
    return r;
  }), { maxBody: maxListBody });
  route('POST', '/internal/staff/watchlists/download', ({ bank, body }) => attempt(async () => {
    const r = await bank.watchlists.download(String(body?.source ?? ''), actorOf(body));
    bank.store.screenEveryoneAgain();
    return r;
  }));
  route('POST', '/internal/staff/watchlists/:id/remove', ({ bank, params, body }) => {
    if (!bank.watchlists.remove(positiveId(params.id, 'id'), actorOf(body))) throw new HttpError(404, 'That list is not loaded.');
    return { ok: true };
  });

  // ---- cases
  route('GET', '/internal/staff/cases', ({ bank, query }) => ({ cases: bank.store.cases({ status: query.get('status') || null, clientId: optionalId(query.get('clientId'), 'clientId') }) }));
  route('GET', '/internal/staff/cases/:id', ({ bank, params }) => bank.store.case(positiveId(params.id, 'id')) ?? (() => { throw new HttpError(404, 'No such case.'); })());
  route('POST', '/internal/staff/cases', ({ bank, body }) => {
    if (!['transaction', 'fraud', 'other'].includes(body?.kind)) throw new HttpError(400, 'Choose the kind of case.');
    const actor = actorOf(body);
    const { id } = bank.store.openCase({ kind: body.kind, clientId: optionalId(body?.clientId, 'clientId'), title: need(text(body?.title, 200), 'Give the case a title.'), detail: { openedBy: actor }, dueAt: Date.now() + 86_400_000, actor });
    return bank.store.updateCase(id, { note: text(body?.note, 4000), actor });
  });
  route('POST', '/internal/staff/cases/:id', ({ bank, params, body }) => {
    const id = positiveId(params.id, 'id');
    if (body?.status && !STATUSES.includes(body.status)) throw new HttpError(400, `status must be ${STATUSES.join(', ')}.`);
    const note = text(body?.note, 4000);
    if (body?.status === 'closed' && note.length < 10) throw new HttpError(400, 'Say why the case is being closed (at least 10 characters).');
    const done = bank.store.updateCase(id, { status: body?.status, assignee: body?.assignee === undefined ? undefined : text(body.assignee, 100) || null, note, actor: actorOf(body) });
    if (!done) throw new HttpError(404, 'No such case.');
    return done;
  });

  // ---- reports to the NFIU: drafted by one officer, approved by another, filed on goAML, and the filing reference kept here
  route('GET', '/internal/staff/reports', ({ bank }) => ({ reports: bank.store.reports(), kinds: REPORTS }));
  route('POST', '/internal/staff/reports', ({ bank, body }) => {
    if (!REPORTS[body?.kind]) throw new HttpError(400, 'kind must be STR or CTR.');
    const clientId = positiveId(body?.clientId, 'clientId');
    const narrative = text(body?.narrative, 8000);
    if (body.kind === 'STR' && narrative.length < 50) throw new HttpError(400, 'Describe what is suspicious (at least 50 characters).');
    const policy = bank.engine.policy;
    const days = Math.min(365, Math.max(1, Number(body?.days) || 30));
    const customer = bank.store.customer(clientId);
    const caseId = optionalId(body?.caseId, 'caseId');
    return bank.store.createReport({
      kind: body.kind, caseId, clientId, actor: actorOf(body),
      dueAt: Date.now() + (body.kind === 'STR' ? policy.strDueHours * 3_600_000 : policy.ctrDueDays * 86_400_000),
      content: { narrative, customer: customer?.name ?? null, tier: customer?.tier ?? null, risk: customer?.result ?? null, periodDays: days, transactions: bank.store.transfersOf(clientId, Date.now() - days * 86_400_000) }
    });
  });
  route('POST', '/internal/staff/reports/:id/approve', ({ bank, params, body }) => {
    const r = bank.store.report(positiveId(params.id, 'id'));
    if (!r) throw new HttpError(404, 'No such report.');
    if (r.status !== 'draft') throw new HttpError(409, 'This report is already approved.');
    const actor = actorOf(body);
    if (r.preparedBy === actor) throw new HttpError(403, 'Someone other than the person who prepared a report must approve it.');
    return bank.store.moveReport(r.id, { status: 'approved', approvedBy: actor, actor });
  });
  route('POST', '/internal/staff/reports/:id/file', ({ bank, params, body }) => {
    const r = bank.store.report(positiveId(params.id, 'id'));
    if (!r) throw new HttpError(404, 'No such report.');
    if (r.status !== 'approved') throw new HttpError(409, r.status === 'filed' ? 'This report is already filed.' : 'A report must be approved before it is filed.');
    return bank.store.moveReport(r.id, { status: 'filed', filedRef: need(text(body?.reference, 80), 'Enter the goAML reference.'), actor: actorOf(body) });
  });
  route('GET', '/internal/staff/reports/:id/export', ({ bank, params }) => {
    const r = bank.store.report(positiveId(params.id, 'id'));
    if (!r) throw new HttpError(404, 'No such report.');
    const c = r.content;
    const head = [['Report', REPORTS[r.kind]], ['Report number', r.id], ['Status', r.status], ['Customer ID', r.clientId], ['Customer', c.customer], ['KYC tier', c.tier], ['Screening result', c.risk], ['Prepared by', r.preparedBy], ['Approved by', r.approvedBy], ['Due', r.dueAt], ['goAML reference', r.filedRef], ['Narrative', c.narrative], []];
    return { fileName: `${r.kind}-${r.id}.csv`, csv: `${toCsv(['Field', 'Value'], head)}\r\n${toCsv(['Date', 'Reference', 'Amount (NGN)', 'Flags'], c.transactions.map((t) => [t.at, t.reference, t.amount, t.flags.join(' ')]))}` };
  });

  // ---- audit log
  const page = (bank, query, limit) => bank.store.auditPage({ type: query.get('type') || null, clientId: optionalId(query.get('clientId'), 'clientId'), before: optionalId(query.get('before'), 'before'), limit });
  route('GET', '/internal/staff/audit', ({ bank, query }) => ({ events: page(bank, query, 100), types: bank.store.auditTypes() }));
  route('GET', '/internal/staff/audit/export', ({ bank, query }) => ({ fileName: 'compliance-audit-log.csv', csv: toCsv(['No.', 'Time (UTC)', 'Event', 'Who', 'Customer ID', 'Details', 'Seal'], page(bank, query, 20_000).map((e) => [e.seq, e.at, e.type, e.actor, e.clientId, e.detail, e.hash])) }));
}
