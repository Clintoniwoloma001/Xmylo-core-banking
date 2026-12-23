// Scheduled reports, Brevo and customer alerts.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { mkdtempSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { CoreError } from '../../compliance/server/core.mjs';
import { createBrevoMailer } from '../../customer-web/server/mail.mjs';
import { createAlerts } from './alerts.mjs';
import { createReports, nextRun, periodOf } from './reports.mjs';
import { openStore } from './store.mjs';
import { document } from './word.mjs';
import { workbook } from './xlsx.mjs';
import { MONITOR, RAW, arrange, risk } from './portfolio.mjs';

const T = (s) => Date.parse(s);
const HEAD = { officeId: 1, can: () => true };
const LIST = ['Bank Position Summary', 'Savings Transaction Journal', 'Large Transactions (CTR candidates)', 'CBN Assets and Liabilities', 'CBN Deposit Structure', 'CBN Loan Classification and Provisioning', 'CBN Loans by Purpose', 'Savings Account Balances', 'Customer KYC Status']
  .map((reportName) => ({ reportName, reportType: 'Table', useReport: true, reportCategory: 'X', reportParameters: [{ parameterName: 'OfficeIdSelectOne' }, { parameterName: 'startDateSelect' }, { parameterName: 'endDateSelect' }] }));

function setup({ start = '2026-12-22T09:00:00+01:00', domains = [] } = {}) {
  let t = T(start);
  const s = { asked: [], outbox: [], down: false, mailFails: () => false };
  const now = () => t;
  const store = openStore({ file: ':memory:', dataKey: 'x'.repeat(40), now });
  const core = {
    async get(q) {
      if (q === 'reports') return [...LIST, { reportName: 'Loan Schedule', reportType: 'Table', useReport: true, reportParameters: [{ parameterName: 'loanIdSelect' }] }];
      if (q === 'offices') return [{ id: 1, name: 'Head Office' }, { id: 5, name: 'Yaba' }];
      if (s.down) throw new Error('not answering');
      s.asked.push(decodeURIComponent(q));
      if (/Large/.test(q)) throw new CoreError(403, { defaultUserMessage: 'Not permitted' }, q);
      return { columnHeaders: [{ columnName: 'Item' }, { columnName: 'Count' }, { columnName: 'Amount' }], data: [{ row: ['Deposits', 3, 1500.5] }] };
    }
  };
  const mailer = { label: 'test', async send(m) { if (s.mailFails(m.to)) throw new Error('mailbox busy'); s.outbox.push(m); return { messageId: 'm' }; } };
  const reports = createReports({ core, store, mailer, bankName: 'Test MFB', domains, now });
  return Object.assign(s, { store, reports, to: (x) => (t = T(x)), add: (ms) => (t += ms) });
}
const daily = (over = {}) => ({ name: 'Daily', frequency: 'daily', time: '02:30', format: 'xlsx', reports: ['Bank Position Summary'], recipients: ['md@bank.ng'], officeId: 1, ...over });
const as = { actor: 'ngozi', access: HEAD };

test('due times and periods are in Lagos time', () => {
  const eod = daily();
  assert.equal(nextRun(eod, T('2026-12-22T09:00:00+01:00')), T('2026-12-23T02:30:00+01:00'));
  assert.deepEqual(periodOf(eod, T('2026-12-23T02:30:00+01:00')), { from: '2026-12-22', to: '2026-12-22' });
  assert.deepEqual(periodOf(daily({ time: '18:00' }), T('2026-12-23T18:00:00+01:00')), { from: '2026-12-23', to: '2026-12-23' });
  assert.deepEqual(periodOf(daily({ time: '00:15' }), T('2027-01-01T00:15:00+01:00')), { from: '2026-12-31', to: '2026-12-31' }); // still last year in UTC
  const eom = { frequency: 'monthly', monthDay: 1, time: '03:00' };
  assert.equal(nextRun(eom, T('2026-12-22T09:00:00+01:00')), T('2027-01-01T03:00:00+01:00'));
  assert.deepEqual(periodOf(eom, T('2027-03-01T03:00:00+01:00')), { from: '2027-02-01', to: '2027-02-28' });
  assert.equal(nextRun({ ...eom, monthDay: 'last', time: '23:00' }, T('2028-02-03T00:00:00+01:00')), T('2028-02-29T23:00:00+01:00'));
  assert.equal(nextRun({ frequency: 'weekly', weekday: 1, time: '06:00' }, T('2026-12-22T09:00:00+01:00')), T('2026-12-28T06:00:00+01:00'));
});

test('end of day and end of month reports are produced without any setting up', async () => {
  const s = setup({ start: '2026-12-31T09:00:00+01:00' });
  await s.reports.tick();
  assert.equal(s.asked.length, 0);
  s.to('2027-01-01T03:05:00+01:00');
  await s.reports.tick();
  const { runs, schedules } = await s.reports.overview(HEAD);
  assert.equal(schedules.length, 3);
  assert.deepEqual(runs.map((r) => [r.name, r.from, r.to, r.status]).sort(), [['Daily loan portfolio and PAR', '2026-12-31', '2026-12-31', 'ready'], ['End of day', '2026-12-31', '2026-12-31', 'ready'], ['End of month', '2026-12-01', '2026-12-31', 'ready']]);
  assert.ok(s.asked.some((q) => /CBN Assets.*R_officeId=1&R_startDate=2026-12-01&R_endDate=2026-12-31/.test(q)));
  assert.equal(s.outbox.length, 0);
  assert.equal(runs.find((r) => r.name === 'End of day').contents.find((c) => /Large/.test(c.title)).rows, null); // one refused report does not stop the rest
  await s.reports.tick();
  assert.equal((await s.reports.overview(HEAD)).runs.length, 3);
});

test('emails go out once per person, and only the failed address is tried again', async () => {
  const s = setup();
  await s.reports.save(null, daily({ recipients: ['md@bank.ng', 'cfo@bank.ng'] }), as);
  s.mailFails = (to) => to === 'cfo@bank.ng';
  s.to('2026-12-23T02:31:00+01:00');
  await s.reports.tick();
  assert.deepEqual(s.outbox.map((m) => m.to), ['md@bank.ng']);
  s.mailFails = () => false;
  s.add(3 * 60_000);
  await s.reports.tick();
  assert.deepEqual(s.outbox.map((m) => m.to), ['md@bank.ng', 'cfo@bank.ng']);
  assert.match(s.outbox[0].subject, /Test MFB: Daily, 2026-12-22/);
  assert.match(s.outbox[0].text, /Deposits: 3 \(NGN 1,500\.5\)/);
  assert.equal(s.outbox[0].attachments[0].name, 'daily-2026-12-22.xlsx');
  assert.equal((await s.reports.overview(HEAD)).runs.find((r) => r.name === 'Daily').status, 'sent');
});

test('core banking down at the time: produced when it is back; days missed are caught up', async () => {
  const s = setup();
  await s.reports.save(null, daily(), as);
  s.down = true;
  s.to('2026-12-23T02:31:00+01:00');
  await s.reports.tick();
  assert.equal(s.outbox.length, 0);
  s.down = false;
  s.to('2026-12-25T09:00:00+01:00');
  for (let i = 0; i < 4; i++) await s.reports.tick();
  assert.deepEqual(s.outbox.map((m) => m.subject.slice(-10)).sort(), ['2026-12-22', '2026-12-23', '2026-12-24']);
});

test('who may do what: roles, branches and email domains', async () => {
  const s = setup({ domains: ['bank.ng'] });
  await assert.rejects(s.reports.save(null, daily({ recipients: ['me@gmail.com'] }), as), /only go to bank\.ng/);
  await assert.rejects(s.reports.save(null, daily({ recipients: ['a@bank.ng\r\nBcc: x@evil.ng'] }), as), /not an email/);
  await assert.rejects(s.reports.save(null, daily({ reports: ['Loan Schedule'] }), as), /cannot be sent automatically/);
  const yaba = { officeId: 5, can: (...p) => p.includes('READ_Bank Position Summary') };
  const other = { actor: 'sade', access: yaba };
  await assert.rejects(s.reports.save(null, daily(), other), (e) => e.status === 403); // head office's figures
  await assert.rejects(s.reports.save(null, daily({ officeId: 5, reports: ['Savings Account Balances'] }), other), (e) => e.status === 403);
  const own = await s.reports.save(null, daily({ officeId: 5 }), other);
  const head = await s.reports.save(null, daily(), as);
  assert.deepEqual((await s.reports.overview(yaba)).schedules.map((x) => x.id), [own.id]);
  await assert.rejects(s.reports.runNow(head.id, {}, other), (e) => e.status === 404);
  const run = await s.reports.runNow(head.id, { from: '2026-12-01', to: '2026-12-05' }, as);
  assert.equal(run.status, 'ready');
  assert.equal(s.outbox.length, 0); // "produce now" does not email unless asked
  await assert.rejects(s.reports.file(run.id, 0, other), (e) => e.status === 404);
  assert.match((await s.reports.file(run.id, 0, as)).fileName, /daily-2026-12-01-to-2026-12-05\.xlsx/);
});

test('the Excel file is a valid workbook, and text cannot act as a formula', () => {
  const file = workbook([{ title: 'A/B: <x>', note: 'n', columns: ['Name', 'NGN'], rows: [['=HYPERLINK("x")', 12.5], ['Ada & Co', 3]] }, { title: 'A/B: <x>', columns: ['C'], rows: [] }]);
  const at = path.join(mkdtempSync(path.join(tmpdir(), 'xlsx-')), 't.xlsx');
  writeFileSync(at, file);
  let sheet;
  try {
    sheet = execFileSync('unzip', ['-p', at, 'xl/worksheets/sheet1.xml'], { encoding: 'utf8' }); // unzip checks each CRC
  } catch (error) {
    if (error.code === 'ENOENT') return; // no unzip in this image
    throw error;
  }
  assert.match(sheet, /t="inlineStr" s="0"><is><t xml:space="preserve">=HYPERLINK/);
  assert.doesNotMatch(sheet, /<f>/);
  assert.match(sheet, /<v>12\.5<\/v>/);
});

test('Brevo: request shape, attachments, and refusals without the key in the message', async () => {
  const calls = [];
  let status = 201;
  const mailer = createBrevoMailer({ apiKey: 'secret-key', from: 'Test MFB <reports@bank.ng>', fetchImpl: async (url, o) => (calls.push([String(url), o]), new Response(JSON.stringify(status === 201 ? { messageId: '<1@x>' } : { code: 'unauthorized', message: 'Key not found' }), { status })) });
  assert.deepEqual(await mailer.send({ to: 'md@bank.ng', subject: 'S', text: 'a <b>', attachments: [{ name: 'r.xlsx', content: 'QUJD' }] }), { messageId: '<1@x>' });
  const [url, o] = calls[0];
  assert.equal(url, 'https://api.brevo.com/v3/smtp/email');
  assert.equal(o.headers['api-key'], 'secret-key');
  const b = JSON.parse(o.body);
  assert.deepEqual([b.sender, b.to, b.attachment], [{ email: 'reports@bank.ng', name: 'Test MFB' }, [{ email: 'md@bank.ng' }], [{ name: 'r.xlsx', content: 'QUJD' }]]);
  assert.match(b.htmlContent, /a &lt;b&gt;/);
  status = 401;
  await assert.rejects(mailer.send({ to: 'md@bank.ng', subject: 'S', text: 't' }), (e) => /401 unauthorized/.test(e.message) && !e.message.includes('secret-key'));
});

test('customers hear once about each posting, its reversal, and repayments due', async () => {
  let t = T('2026-12-22T09:00:00+01:00');
  const store = openStore({ file: ':memory:', dataKey: 'x'.repeat(40), now: () => t });
  const sent = [];
  let tx = [{ id: 7, email: 'ada@x.ng', name: 'Ada', account: '000000001', type: 2, amount: 5000, balance: 100, reference: 'XMY1', reversed: false }, { id: 8, email: 'ada@x.ng', name: 'Ada', account: '000000001', type: 2, amount: 9, balance: 100, reversed: true }];
  const due = [{ loan: '000000009', installment: 2, days: 3, email: 'ada@x.ng', name: 'Ada', amount: 700 }];
  const table = (list) => ({ columnHeaders: Object.keys(list[0]).map((columnName) => ({ columnName })), data: list.map((x) => ({ row: Object.values(x) })) });
  const alerts = createAlerts({ core: { get: async (q) => table(/Alerts/.test(q) ? tx.map((x) => ({ reference: null, ...x })) : due) }, store, bankName: 'Test MFB', now: () => t, notify: { email: async (...m) => void sent.push(m) } });
  const look = async () => { sent.length = 0; await alerts.tick(); t += 61_000; return sent.map((m) => m[1]); };
  assert.deepEqual(await look(), ['Test MFB: debit of NGN 5,000.00', 'Test MFB: loan repayment due']);
  assert.match(sent[0][2], /\*\*\*\*0001/);
  assert.doesNotMatch(sent[0][2], /000000001/);
  assert.deepEqual(await look(), []);
  tx = [{ ...tx[0], reversed: true }];
  assert.deepEqual(await look(), ['Test MFB: debit of NGN 5,000.00 reversed']);
  assert.deepEqual(await look(), []);
});

const MONITOR_COLUMNS = ['Level', 'Branch / officer', 'Last month number', 'Last month value (NGN)', 'Today number', 'Today value (NGN)', 'Growth number', 'Growth value (NGN)', 'PAR %', 'Flag', 'Risk status', 'Disbursed number', 'Disbursed value (NGN)', 'Target number', 'Target value (NGN)', 'Achieved %', 'Run rate %', 'In arrears number', 'Loan arrears (NGN)', 'PAR 30 days + %', 'Principal at risk (NGN)', 'Principal at risk 30 days + (NGN)', 'Officer ID'];
const line = (level, name, today, par, id) => [level, name, 1, 100, 1, today, 0, today - 100, Math.round((10000 * par) / today) / 100, 0, '', 0, 0, null, null, null, null, par ? 1 : 0, par / 2, 0, par, 0, id];

test('portfolio monitor: an officer in two branches is added up once, worst first, with the bank\'s risk bands', () => {
  const rows = [line('Bank', 'Head Office', 4000, 300, null), line('Branch', 'Yaba', 1000, 10, null), line('Officer', 'OJO, T', 1000, 10, 7), line('Branch', 'Ikeja', 3000, 290, null), line('Officer', 'OJO, T', 1000, 290, 7), line('Officer', 'BELLO, A', 2000, 0, 8)];
  const [all, branches, officers] = arrange({ title: MONITOR, columns: MONITOR_COLUMNS, rows }, { to: '2026-11-30', bankName: 'Test MFB' });
  assert.equal(all.rows.length, 6);
  assert.deepEqual(branches.rows.map((r) => r[1]), ['Ikeja', 'Yaba']);
  assert.deepEqual(officers.rows.map((r) => [r[1], r[5], r[8], r[10]]), [['OJO, T', 2000, 15, 'Stop & Recover'], ['BELLO, A', 2000, 0, 'Continue Lending']]);
  assert.ok(!all.columns.includes('Officer ID'));
  assert.deepEqual([0, 4.86, 4.96, 5.17, 8.01, 8.2, 100].map((p) => risk(p)[0]), [3, 3, 2, 2, 2, 1, 1]); // edges seen in the bank's own file
});

test('one schedule makes Excel, Word and CSV; Word shows the main columns, the others all of them', async () => {
  const columns = ['S/N', 'Account No.', 'Account Officer', 'Customer Name', 'Gender', 'Branch', 'Disbursement Date', 'Maturation Date', 'Product', 'Loan Amount', 'Total Outst. Prin.', 'Loan Arrears', 'Days OverDue', 'Status', 'BVN'];
  const rows = [[1, '0001', 'OJO, T', 'Ada & <Co>', 'Female', 'Yaba', '01-Sep-2026', '01-Mar-2027', 'SME', 300000, 200000, 55000, 20, 'Pass And Watch', '22200000001'], [2, '0002', 'OJO, T', 'Musa', 'Male', 'Yaba', '01-Sep-2026', '01-Mar-2027', 'SME', 300000, 100000, 0, 0, 'Performing', null]];
  const [sheet] = arrange({ title: RAW, columns, rows }, { to: '2026-11-30', bankName: 'Test MFB', branch: 'All' });
  assert.equal(sheet.head[2][3], 'Total Performing Loans - 100,000.00 - Count - 1');
  assert.equal(sheet.head[3][3], 'Total Pass and Watch Loans - 200,000.00 - Count - 1');
  const word = document([sheet]).length;
  assert.ok(word > 1000 && !sheet.word.includes(-1) && !sheet.word.includes(columns.indexOf('BVN')));
  const s = setup();
  const saved = await s.reports.save(null, daily({ format: 'all', recipients: [] }), as);
  const run = await s.reports.runNow(saved.id, { from: '2026-12-21', to: '2026-12-21' }, as);
  assert.deepEqual(run.files, ['daily-2026-12-21.xlsx', 'daily-2026-12-21.docx', 'bank-position-summary-2026-12-21.csv']);
});
