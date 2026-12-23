// Scheduled reports: end of day, weekly, end of month. Each schedule names its reports, its time (Lagos), the
// branch, the file type and who gets it. Files are produced from core banking's own reports plus the hub's payment
// records, kept (encrypted) for download, and emailed through the bank's mailer (Brevo or SMTP).
//
// A run is written down before any work, so a restart finishes it, and each address is ticked off as it is sent,
// so a retry never emails the same person twice. Times missed while the hub was down are caught up (one week).
import { isEmail } from '../../customer-web/server/mail.mjs';
import { CoreError } from '../../compliance/server/core.mjs';
import { ClientError, invalid } from './errors.mjs';
import { csv } from './reconcile.mjs';
import { workbook } from './xlsx.mjs';
import { document } from './word.mjs';
import { MONITOR, RAW, arrange } from './portfolio.mjs';

const DAY = 86_400_000;
const LAGOS = 3_600_000; // UTC+1 all year
const MAX_ATTACHMENT = 7 * 1024 * 1024;
const MAX_TRIES = 12;
const KEEP_FILES_MS = 100 * DAY;

/** What the bank gets without setting anything up; it only has to add email addresses. */
export const DEFAULT_SCHEDULES = [
  { name: 'End of day', frequency: 'daily', time: '02:30', format: 'xlsx', reports: ['Bank Position Summary', 'Trial Balance Table', 'Savings Transaction Journal', 'Digital Payments', 'Payments Needing Attention', 'Large Transactions (CTR candidates)'] },
  { name: 'End of month', frequency: 'monthly', monthDay: 1, time: '03:00', format: 'xlsx', reports: ['Bank Position Summary', 'Trial Balance Table', 'Balance Sheet Table', 'Income Statement Table', 'CBN Assets and Liabilities', 'CBN Deposit Structure', 'CBN Loan Classification and Provisioning', 'CBN Loans by Purpose', 'Savings Account Balances', 'Digital Payments', 'Large Transactions (CTR candidates)', 'Customer KYC Status'] }
];

/** Came later than the two above, so banks that already have those get it too. */
export const PORTFOLIO_SCHEDULE = { name: 'Daily loan portfolio and PAR', frequency: 'daily', time: '02:45', format: 'all', reports: [MONITOR, RAW] };

/** Reports the hub makes itself, and the core banking permission that opens each. */
const HUB_REPORTS = [
  { name: 'Digital Payments', category: 'Payments', about: 'Every interbank transfer and bill payment in the period, with provider, fee and outcome.', permission: 'READ_JOURNALENTRY' },
  { name: 'Payments Needing Attention', category: 'Payments', about: 'Payments refunded, still waiting for an answer, or needing a decision.', permission: 'READ_JOURNALENTRY' }
];

/** Report settings the scheduler can fill in: period, branch, "all" for the rest. Anything else stays manual. */
const FILL = { officeid: 'office', branch: 'office', office: 'office', startdate: 'start', fromdate: 'start', enddate: 'end', todate: 'end', date: 'end', ondate: 'end', asondate: 'end', currencyid: '-1', loanofficerid: '-1', loanproductid: '-1', loanpurposeid: '-1', fundid: '-1', savingsproductid: '-1', partype: '1', obligdatetype: '1' };

const iso = (t) => new Date(t).toISOString().slice(0, 10);
const lagosDay = (t) => iso(t + LAGOS);
const at = (date, time) => Date.parse(`${date}T${time}:00+01:00`);
const lastOfMonth = (date) => iso(Date.UTC(Number(date.slice(0, 4)), Number(date.slice(5, 7)), 0));

/** The first time after `after` that this schedule is due. */
export function nextRun(s, after) {
  for (let i = 0; i <= 62; i++) {
    const date = iso(after + LAGOS + i * DAY);
    const right =
      s.frequency === 'daily' ||
      (s.frequency === 'weekly' && new Date(`${date}T00:00:00Z`).getUTCDay() === s.weekday) ||
      (s.frequency === 'monthly' && (s.monthDay === 'last' ? date === lastOfMonth(date) : Number(date.slice(8)) === s.monthDay));
    if (right && at(date, s.time) > after) return at(date, s.time);
  }
  throw new Error('This schedule never runs.');
}

/** The dates a run covers. A morning run is about the day before: "end of day" at 02:30 covers yesterday in full. */
export function periodOf(s, due) {
  const today = lagosDay(due);
  const upTo = s.time < '12:00' ? iso(Date.parse(today) - DAY) : today;
  if (s.frequency === 'daily') return { from: upTo, to: upTo };
  if (s.frequency === 'weekly') return { from: iso(Date.parse(upTo) - 6 * DAY), to: upTo };
  if (s.monthDay === 'last') return { from: `${today.slice(0, 8)}01`, to: today };
  const previous = iso(Date.parse(`${today.slice(0, 8)}01`) - DAY);
  return { from: `${previous.slice(0, 8)}01`, to: previous };
}

/** @param {{ core: any, store: any, mailer: any, bankName: string, domains?: string[], log?: (l: string) => void, now?: () => number }} deps */
export function createReports({ core, store, mailer, bankName, domains = [], log = () => {}, now = () => Date.now() }) {
  let held = { at: 0, list: null };

  /** Reports that can run by themselves. */
  async function catalogue() {
    if (held.list && now() - held.at < 5 * 60_000) return held.list;
    const list = ((await core.get('reports')) ?? [])
      .filter((r) => r.useReport && r.reportType === 'Table' && !HUB_REPORTS.some((h) => h.name === r.reportName))
      .map((r) => {
        const params = (r.reportParameters ?? []).map((p) => {
          const name = p.reportParameterName || p.parameterName;
          const key = String(name).replace(/Select(One|All)?$/i, '').toLowerCase();
          return { key };
        });
        return { name: r.reportName, category: r.reportCategory || 'Other', about: r.description || '', permission: `READ_${r.reportName}`, automatic: params.every((p) => FILL[p.key]), params: params.map((p) => p.key) };
      });
    held = { at: now(), list: [...HUB_REPORTS.map((r) => ({ ...r, automatic: true })), ...list].sort((a, b) => a.category.localeCompare(b.category) || a.name.localeCompare(b.name)) };
    return held.list;
  }

  const allowedAddress = (email) => isEmail(email) && (!domains.length || domains.includes(email.split('@')[1].toLowerCase()));

  async function checked(q, access) {
    const text = (v) => String(v ?? '').trim();
    const name = text(q?.name);
    if (!name || name.length > 80) throw invalid('Give the schedule a name (up to 80 characters).', 'name');
    if (!['daily', 'weekly', 'monthly'].includes(q.frequency)) throw invalid('Choose how often to send it.', 'frequency');
    if (!/^([01]\d|2[0-3]):[0-5]\d$/.test(q.time ?? '')) throw invalid('Choose a time, such as 02:30.', 'time');
    const weekday = Number(q.weekday);
    if (q.frequency === 'weekly' && !(Number.isInteger(weekday) && weekday >= 0 && weekday <= 6)) throw invalid('Choose the day of the week.', 'weekday');
    const monthDay = q.monthDay === 'last' ? 'last' : Number(q.monthDay);
    if (q.frequency === 'monthly' && monthDay !== 'last' && !(Number.isInteger(monthDay) && monthDay >= 1 && monthDay <= 28)) throw invalid('Choose a day from 1 to 28, or the last day.', 'monthDay');
    if (!['xlsx', 'csv', 'docx', 'all'].includes(q.format)) throw invalid('Choose Excel, CSV, Word or all three.', 'format');
    const known = await catalogue();
    const reports = [...new Set(Array.isArray(q.reports) ? q.reports.map(String) : [])];
    if (!reports.length || reports.length > 20) throw invalid('Choose from 1 to 20 reports.', 'reports');
    for (const r of reports) {
      const k = known.find((x) => x.name === r);
      if (!k?.automatic) throw invalid(`"${r}" cannot be sent automatically.`, 'reports');
      if (!mayRead(access, k)) throw new ClientError(403, `Your role does not include the report "${r}".`, { code: 'NOT_ALLOWED' });
    }
    const recipients = [...new Set((Array.isArray(q.recipients) ? q.recipients : []).map((e) => text(e).toLowerCase()).filter(Boolean))];
    if (recipients.length > 30) throw invalid('Up to 30 email addresses.', 'recipients');
    for (const e of recipients) {
      if (!isEmail(e)) throw invalid(`"${e.slice(0, 80)}" is not an email address.`, 'recipients');
      if (!allowedAddress(e)) throw invalid(`Reports may only go to ${domains.join(', ')} addresses. "${e}" is not one.`, 'recipients');
    }
    const officeId = Number(q.officeId ?? access.officeId ?? 1);
    if (!Number.isInteger(officeId) || officeId < 1) throw invalid('Choose the branch.', 'officeId');
    officeAllowed(access, officeId);
    return { name, frequency: q.frequency, time: q.time, weekday: q.frequency === 'weekly' ? weekday : null, monthDay: q.frequency === 'monthly' ? monthDay : null, format: q.format, reports, recipients, officeId };
  }
  const mayRead = (access, r) => access.can('REPORTING_SUPER_USER', r.permission);
  /** Head office staff may report on any branch; everyone else only on their own. */
  function officeAllowed(access, officeId) {
    if (access.officeId !== 1 && access.officeId !== officeId) throw new ClientError(403, 'You can only use your own branch.', { code: 'NOT_ALLOWED' });
  }
  const visible = (access, s) => access.officeId === 1 || access.officeId === s.officeId;
  function scheduleFor(id, access) {
    const s = store.schedule(id);
    if (!s || !visible(access, s)) throw new ClientError(404, 'No such schedule.');
    return s;
  }

  // -------- making the files

  async function fromCore(r, { from, to, officeId }) {
    const fill = { office: String(officeId), start: from, end: to };
    const q = new URLSearchParams({ genericResultSet: 'true', locale: 'en', dateFormat: 'yyyy-MM-dd' });
    const names = { officeid: 'officeId', startdate: 'startDate', enddate: 'endDate', fromdate: 'fromDate', todate: 'toDate', currencyid: 'currencyId', loanofficerid: 'loanOfficerId', loanproductid: 'loanProductId', loanpurposeid: 'loanPurposeId', fundid: 'fundId', savingsproductid: 'savingsProductId', partype: 'parType', obligdatetype: 'obligDateType', ondate: 'ondate', asondate: 'asOnDate' };
    for (const key of r.params) q.set(`R_${names[key] ?? key}`, fill[FILL[key]] ?? FILL[key]);
    const answer = await core.get(`runreports/${encodeURIComponent(r.name)}?${q}`);
    // Fineract sends dates as [2026,12,31] or text.
    const plain = (v) => (Array.isArray(v) ? v.slice(0, 3).map((n) => String(n).padStart(2, '0')).join('-') : v);
    return { columns: (answer?.columnHeaders ?? []).map((c) => c.columnName), rows: (answer?.data ?? []).map((d) => d.row.map(plain)) };
  }

  function fromHub(name, { from, to }) {
    const list = store.paymentsBetween(at(from, '00:00'), at(to, '00:00') + DAY, 200_000);
    const shown = name === 'Digital Payments' ? list : list.filter((p) => p.status !== 'successful');
    return {
      columns: ['Reference', 'Date and time', 'Kind', 'Provider', 'Provider reference', 'Amount (NGN)', 'Fee (NGN)', 'Status', 'To', 'Detail'],
      rows: shown.map((p) => [p.id, new Date(p.createdAt + LAGOS).toISOString().slice(0, 16).replace('T', ' '), p.kind, p.provider ?? '', p.providerRef ?? '', p.amount, p.fee, p.status.replace('_', ' '), p.detail?.accountName ?? p.detail?.billerName ?? '', p.detail?.message ?? ''])
    };
  }

  /** Makes every report of a run. One that core banking refuses is named in the file; an outage stops the run for a retry. */
  async function produce({ reports, from, to, officeId, format, name }) {
    const known = await catalogue();
    const sheets = [];
    for (const title of reports) {
      const r = known.find((x) => x.name === title);
      const note = `${from === to ? from : `${from} to ${to}`} · produced ${new Date(now() + LAGOS).toISOString().slice(0, 16).replace('T', ' ')} (Lagos)`;
      try {
        if (!r?.automatic) throw new CoreError(404, { defaultUserMessage: 'This report no longer exists.' }, title);
        const t = HUB_REPORTS.some((h) => h.name === title) ? fromHub(title, { from, to }) : await fromCore(r, { from, to, officeId });
        sheets.push({ title, note, ...t });
      } catch (error) {
        if (!(error instanceof CoreError) || error.status >= 500 || error.status === 401) throw error;
        log(`report "${title}" refused: ${error.message}`);
        sheets.push({ title, note, columns: ['This report could not be produced'], rows: [[error.message]], failed: true });
      }
    }
    const stem = (s) => s.toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-|-$/g, '');
    const period = from === to ? from : `${from}-to-${to}`;
    let branch = 'All';
    if (officeId !== 1 && reports.includes(RAW)) branch = (await core.get(`offices/${officeId}`))?.name ?? 'All';
    const laid = sheets.flatMap((s) => arrange(s, { to, bankName, branch }));
    const files = [];
    const add = (file, buffer) => files.push({ name: file, content: buffer.toString('base64') });
    if (format === 'xlsx' || format === 'all') add(`${stem(name)}-${period}.xlsx`, workbook(laid));
    if (format === 'docx' || format === 'all') add(`${stem(name)}-${period}.docx`, document(laid));
    if (format === 'csv' || format === 'all') for (const s of sheets) add(`${stem(s.title)}-${period}.csv`, Buffer.from(`\ufeff${csv(s.columns, s.rows)}`, 'utf8'));
    const summary = sheets.find((s) => s.title === 'Bank Position Summary' && !s.failed);
    return { files, contents: sheets.map((s) => ({ title: s.title, rows: s.failed ? null : s.rows.length })), highlights: summary ? summary.rows.map((r) => r.slice(0, 3)) : [] };
  }

  // -------- sending

  function letter(run) {
    const esc = (v) => String(v ?? '').replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;');
    const money = (v) => (typeof v === 'number' ? v.toLocaleString('en-NG', { maximumFractionDigits: 2 }) : (v ?? ''));
    const period = run.from === run.to ? run.from : `${run.from} to ${run.to}`;
    const tooBig = run.files.reduce((n, f) => n + f.content.length * 0.75, 0) > MAX_ATTACHMENT;
    const closing = tooBig ? 'The files are too large to email. Download them in the staff console, under Scheduled reports.' : 'The files are attached.';
    const count = (c) => (c.rows === null ? 'could not be produced' : `${c.rows} ${c.rows === 1 ? 'row' : 'rows'}`);
    const secret = `This email holds confidential customer information of ${bankName}. If it reached you by mistake, delete it and tell the bank.`;
    const text = [`${run.name}: ${period}`, '', ...run.highlights.map((h) => `${h[0]}: ${money(h[1])}${h[2] === null || h[2] === undefined ? '' : ` (NGN ${money(h[2])})`}`), ...(run.highlights.length ? [''] : []), ...run.contents.map((c) => `- ${c.title}: ${count(c)}`), '', closing, '', secret].join('\n');
    const cell = 'style="padding:6px 16px 6px 0;border-bottom:1px solid #ddd;text-align:left"';
    const html = `<!doctype html><html lang="en"><body style="font-family:Arial,sans-serif;font-size:14px;color:#1a1a2e"><h1 style="font-size:18px">${esc(run.name)}: ${esc(period)}</h1>${run.highlights.length ? `<table style="border-collapse:collapse"><tr><th ${cell}>Item</th><th ${cell}>Count</th><th ${cell}>NGN</th></tr>${run.highlights.map((h) => `<tr><td ${cell}>${esc(h[0])}</td><td ${cell}>${esc(money(h[1]))}</td><td ${cell}>${esc(money(h[2]))}</td></tr>`).join('')}</table>` : ''}<p>Reports in this email:</p><ul>${run.contents.map((c) => `<li>${esc(c.title)}: ${esc(count(c))}</li>`).join('')}</ul><p>${esc(closing)}</p><p style="color:#555;font-size:12px">${esc(secret)}</p></body></html>`;
    return { subject: `${bankName}: ${run.name}, ${period}`, text, html, attachments: tooBig ? [] : run.files };
  }

  const active = new Set();
  /** Produces what is missing and sends to whoever has not had it. */
  async function work(id) {
    if (active.has(id)) return store.reportRun(id);
    active.add(id);
    try {
      let run = store.reportRun(id);
      if (!run.files.length) {
        try {
          run = store.updateReportRun(id, { data: await produce(run) });
          store.audit('report_produced', { actor: run.startedBy, detail: { run: id, name: run.name, from: run.from, to: run.to, reports: run.reports } });
        } catch (error) {
          return later(run, `Core banking could not produce it: ${error.message}`);
        }
      }
      if (run.recipients.some((r) => !r.sentAt)) {
        const mail = letter(run);
        for (const r of run.recipients) {
          if (r.sentAt) continue;
          try {
            if (!allowedAddress(r.email)) throw new Error('This address is no longer allowed to receive reports.');
            const sent = await mailer.send({ to: r.email, ...mail });
            Object.assign(r, { sentAt: now(), messageId: sent?.messageId ?? null, error: null });
            store.audit('report_emailed', { actor: run.startedBy, detail: { run: id, name: run.name, to: r.email } });
          } catch (error) {
            r.error = String(error.message).slice(0, 200);
          }
          run = store.updateReportRun(id, { data: { recipients: run.recipients } });
        }
      }
      const unsent = run.recipients.filter((r) => !r.sentAt);
      if (unsent.length) return later(run, `Not sent to ${unsent.map((r) => r.email).join(', ')}: ${unsent[0].error}`);
      return store.updateReportRun(id, { status: run.recipients.length ? 'sent' : 'ready', nextTryAt: null, data: { problem: null } });
    } finally {
      active.delete(id);
    }
  }
  function later(run, problem) {
    const tries = (run.tries ?? 0) + 1;
    log(`report run ${run.id} (${run.name}): ${problem}`);
    if (tries >= MAX_TRIES) {
      store.audit('report_failed', { detail: { run: run.id, name: run.name, problem } });
      return store.updateReportRun(run.id, { status: 'failed', nextTryAt: null, data: { tries, problem } });
    }
    return store.updateReportRun(run.id, { status: 'waiting', nextTryAt: now() + Math.min(60, 2 ** tries) * 60_000, data: { tries, problem } });
  }

  const start = (s, period, extra = {}) =>
    store.createReportRun({ scheduleId: s.id, data: { name: s.name, reports: s.reports, format: s.format, officeId: s.officeId, ...period, recipients: s.recipients.map((email) => ({ email, sentAt: null })), files: [], contents: [], highlights: [], startedBy: null, tries: 0, problem: null, ...extra }, nextTryAt: now() });

  /** Called every few seconds: starts what is due and carries on what is unfinished. */
  async function tick() {
    if (store.once('report_defaults')) {
      for (const s of DEFAULT_SCHEDULES) store.saveSchedule({ data: { weekday: null, monthDay: null, recipients: [], officeId: 1, createdBy: 'system', ...s }, active: true, nextRunAt: nextRun(s, now()) });
    }
    if (store.once('report_default_portfolio')) store.saveSchedule({ data: { weekday: null, monthDay: null, recipients: [], officeId: 1, createdBy: 'system', ...PORTFOLIO_SCHEDULE }, active: true, nextRunAt: nextRun(PORTFOLIO_SCHEDULE, now()) });
    for (const s of store.schedulesDue(now())) {
      // Written down together, so a stop here neither loses the run nor repeats it.
      store.transaction(() => {
        if (s.nextRunAt > now() - 7 * DAY) start(s, periodOf(s, s.nextRunAt));
        store.saveSchedule({ id: s.id, nextRunAt: nextRun(s, Math.max(s.nextRunAt, now() - 7 * DAY)) });
      });
    }
    let done = 0;
    for (const id of store.reportRunsDue(now())) {
      await work(id);
      done++;
    }
    store.forgetReportFiles(now() - KEEP_FILES_MS);
    return done;
  }

  // -------- what the staff console shows

  const scheduleView = (s) => ({ id: s.id, name: s.name, frequency: s.frequency, time: s.time, weekday: s.weekday, monthDay: s.monthDay, format: s.format, reports: s.reports, recipients: s.recipients, officeId: s.officeId, active: s.active, nextRunAt: s.active ? new Date(s.nextRunAt).toISOString() : null, covers: periodOf(s, s.nextRunAt), createdBy: s.createdBy });
  const runView = (r) => ({ id: r.id, scheduleId: r.scheduleId, name: r.name, from: r.from, to: r.to, status: r.status, problem: r.problem, startedBy: r.startedBy, createdAt: new Date(r.createdAt).toISOString(), contents: r.contents, files: r.files.map((f) => f.name), recipients: r.recipients.map((x) => ({ email: x.email, sentAt: x.sentAt ? new Date(x.sentAt).toISOString() : null, error: x.error ?? null })) });

  return {
    tick,
    async overview(access) {
      const known = await catalogue();
      const offices = ((await core.get('offices')) ?? []).map((o) => ({ id: o.id, name: o.name })).filter((o) => access.officeId === 1 || o.id === access.officeId);
      return {
        catalogue: known.filter((r) => r.automatic && mayRead(access, r)).map(({ name, category, about }) => ({ name, category, about })),
        offices,
        schedules: store.schedules().filter((s) => visible(access, s)).map(scheduleView),
        runs: store.reportRuns(60).filter((r) => visible(access, r)).map(runView),
        mail: { label: mailer.label ?? 'SMTP', domains }
      };
    },
    async save(id, q, { actor, access }) {
      const before = id ? scheduleFor(id, access) : null;
      const data = await checked({ ...before, ...q }, access);
      const on = q.active === undefined ? (before?.active ?? true) : q.active === true;
      const saved = store.saveSchedule({ id, data: { ...data, createdBy: before?.createdBy ?? actor }, active: on, nextRunAt: nextRun(data, now()) });
      store.audit(id ? 'report_schedule_changed' : 'report_schedule_created', { actor, detail: { schedule: saved.id, ...data, active: on } });
      return scheduleView(saved);
    },
    remove(id, { actor, access }) {
      const s = scheduleFor(id, access);
      store.deleteSchedule(id);
      store.audit('report_schedule_deleted', { actor, detail: { schedule: id, name: s.name, recipients: s.recipients } });
      return { ok: true };
    },
    /** Produces a schedule's reports now, for its usual period or chosen dates; emails them only when asked to. */
    async runNow(id, { from, to, email = false }, { actor, access }) {
      const s = scheduleFor(id, access);
      await checked(s, access); // whoever starts it must be allowed every report in it
      let period = periodOf(s, now());
      if (from || to) {
        const good = (d) => /^\d{4}-\d{2}-\d{2}$/.test(d ?? '') && !Number.isNaN(Date.parse(d));
        if (!good(from) || !good(to) || from > to) throw invalid('Choose a start date and an end date after it.', 'from');
        if (Date.parse(to) - Date.parse(from) > 366 * DAY) throw invalid('Choose a year or less.', 'to');
        period = { from, to };
      }
      if (email && !s.recipients.length) throw invalid('Add an email address to this schedule first.', 'recipients');
      const run = start(s, period, { startedBy: actor, ...(email ? {} : { recipients: [] }) });
      return runView(await work(run.id));
    },
    async retry(id, { actor, access }) {
      const r = store.reportRun(id);
      if (!r || !visible(access, r)) throw new ClientError(404, 'No such run.');
      if (!['failed', 'waiting'].includes(r.status)) throw new ClientError(409, 'This run is already finished.');
      store.updateReportRun(id, { status: 'waiting', nextTryAt: now(), data: { tries: 0 } });
      store.audit('report_retried', { actor, detail: { run: id } });
      return runView(await work(id));
    },
    async file(id, index, { actor, access }) {
      const r = store.reportRun(id);
      if (!r || !visible(access, r)) throw new ClientError(404, 'No such run.');
      const known = await catalogue();
      if (!r.reports.every((name) => mayRead(access, known.find((k) => k.name === name) ?? { permission: `READ_${name}` }))) throw new ClientError(403, 'Your role does not include every report in this file.', { code: 'NOT_ALLOWED' });
      const f = r.files[index];
      if (!f) throw new ClientError(404, 'This file is no longer kept.');
      store.audit('report_downloaded', { actor, detail: { run: id, file: f.name } });
      return { fileName: f.name, base64: f.content };
    },
    async testEmail(to, { actor }) {
      if (!isEmail(to)) throw invalid('Enter an email address.', 'to');
      if (!allowedAddress(to.toLowerCase())) throw invalid(`Reports may only go to ${domains.join(', ')} addresses.`, 'to');
      try {
        await mailer.send({ to, subject: `${bankName}: test email`, text: `This is a test from ${bankName}'s core banking. Report emails will reach this address.` });
      } catch (error) {
        throw new ClientError(502, `The email service refused it: ${error.message}`, { code: 'MAIL' });
      }
      store.audit('report_test_email', { actor, detail: { to } });
      return { ok: true };
    }
  };
}
