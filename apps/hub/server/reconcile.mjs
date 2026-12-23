// Settlement reconciliation: a provider's settlement file against the hub's own payments.
import { ClientError } from './errors.mjs';

const cell = (v) => {
  const s = v === null || v === undefined ? '' : String(v);
  return `"${(/^[=+\-@\t\r]/.test(s) && !/^-?\d+(\.\d+)?$/.test(s) ? `'${s}` : s).replace(/"/g, '""')}"`; // no formulas in a spreadsheet
};
export const csv = (columns, rows) => [columns.map(cell).join(','), ...rows.map((r) => r.map(cell).join(','))].join('\r\n');

/** RFC 4180 CSV to objects keyed by lower-case header. */
export function parseCsv(text) {
  const rows = [];
  let row = [''];
  let quoted = false;
  const src = text.replace(/^\uFEFF/, '');
  for (let i = 0; i < src.length; i++) {
    const c = src[i];
    if (quoted) {
      if (c === '"' && src[i + 1] === '"') { row[row.length - 1] += '"'; i++; }
      else if (c === '"') quoted = false;
      else row[row.length - 1] += c;
    } else if (c === '"') quoted = true;
    else if (c === ',') row.push('');
    else if (c === '\n' || c === '\r') {
      if (c === '\r' && src[i + 1] === '\n') i++;
      rows.push(row);
      row = [''];
    } else row[row.length - 1] += c;
  }
  if (row.length > 1 || row[0]) rows.push(row);
  const full = rows.filter((r) => r.some((x) => x.trim()));
  const head = (full.shift() ?? []).map((h) => h.trim().toLowerCase().replace(/[\s_-]+/g, ' '));
  return full.map((r) => Object.fromEntries(head.map((h, i) => [h, (r[i] ?? '').trim()])));
}

const pick = (row, names) => names.map((n) => row[n]).find((v) => v);
const kobo = (v) => Math.round(Number(String(v ?? '').replace(/[^0-9.-]/g, '')) * 100);

/** Every difference is listed; nothing is changed. The payments team decides what to do about each one. */
export function reconcile(payments, rows) {
  if (!rows.length) throw new ClientError(400, 'The file has no rows.', { field: 'csv' });
  const statement = new Map();
  const duplicates = [];
  let used = 0;
  for (const row of rows) {
    const reference = pick(row, ['reference', 'payment reference', 'merchant reference', 'transaction reference', 'tx ref', 'transaction id', 'session id', 'sessionid']);
    const amount = kobo(pick(row, ['amount', 'amount (ngn)', 'transaction amount', 'settled amount']));
    if (!reference || !Number.isFinite(amount)) continue;
    used++;
    if (statement.has(reference)) duplicates.push({ reference, amount: amount / 100 });
    else statement.set(reference, { reference, amount, status: pick(row, ['status', 'transaction status']) ?? null, seen: false });
  }
  if (!used) throw new ClientError(400, 'The file needs a "reference" column and an "amount" column.', { field: 'csv' });
  const out = { matched: 0, matchedAmount: 0, amountDiffers: [], notInFile: [], notInBank: [], statusDiffers: [], duplicates };
  for (const p of payments) {
    const s = statement.get(p.id) ?? (p.providerRef ? statement.get(p.providerRef) : null);
    const mine = { reference: p.id, amount: p.amount, status: p.status, provider: p.provider };
    if (!s) {
      if (['successful', 'pending', 'needs_review'].includes(p.status)) out.notInFile.push(mine);
      continue;
    }
    s.seen = true;
    const paidThere = s.status === null ? true : /success|settled|paid|complete|approved|^00$/i.test(s.status) && !/unsuccess|not paid|unpaid/i.test(s.status);
    if (s.amount !== Math.round(p.amount * 100)) out.amountDiffers.push({ ...mine, fileAmount: s.amount / 100 });
    else if (paidThere !== (p.status === 'successful')) out.statusDiffers.push({ ...mine, fileStatus: s.status ?? 'in the file' });
    else if (paidThere) {
      out.matched++;
      out.matchedAmount += p.amount;
    }
  }
  for (const s of statement.values()) if (!s.seen) out.notInBank.push({ reference: s.reference, amount: s.amount / 100, status: s.status });
  out.matchedAmount = Math.round(out.matchedAmount * 100) / 100;
  const { matched, matchedAmount, ...lists } = out;
  return { summary: { rows: used, matched, matchedAmount, differences: Object.values(lists).reduce((n, l) => n + l.length, 0) }, ...lists };
}
