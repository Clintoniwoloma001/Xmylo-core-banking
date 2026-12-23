// The two loan portfolio reports, laid out the way the bank's own files are. The figures come from core banking
// (scripts/reports/reports.sql); this only arranges them.
export const RAW = 'Portfolio at Risk (Raw)';
export const MONITOR = 'Portfolio Monitor (Analysed PAR)';

const round = (n) => Math.round((n + Number.EPSILON) * 100) / 100;
const naira = (n) => n.toLocaleString('en-NG', { minimumFractionDigits: 2, maximumFractionDigits: 2 });
const months = ['Jan', 'Feb', 'Mar', 'Apr', 'May', 'Jun', 'Jul', 'Aug', 'Sep', 'Oct', 'Nov', 'Dec'];
const day = (d) => `${d.slice(8)}-${months[Number(d.slice(5, 7)) - 1]}-${d.slice(0, 4)}`;

/** Up to 8% (rounded to one decimal) may still lend with care; from 5% it is watched. The SQL has the same rule. */
export function risk(par) {
  const p = Math.round(par * 10) / 10;
  return p > 8 ? [1, 'Stop & Recover'] : p >= 5 ? [2, 'Watch List'] : [3, 'Continue Lending'];
}
const tone = (flag) => ({ 1: 'stop', 2: 'watch' })[flag] ?? 'go';

function raw(sheet, { to, bankName, branch }) {
  const at = (name) => sheet.columns.indexOf(name);
  const [status, principal] = [at('Status'), at('Total Outst. Prin.')];
  const sum = (label, name) => {
    const those = sheet.rows.filter((r) => r[status] === name);
    return `Total ${label} Loans - ${naira(those.reduce((n, r) => n + Number(r[principal] ?? 0), 0))} - Count - ${those.length}`;
  };
  const word = ['S/N', 'Account Officer', 'Customer Name', 'Branch', 'Product', 'Disbursement Date', 'Maturation Date', 'Loan Amount', 'Total Outst. Prin.', 'Loan Arrears', 'Days OverDue', 'Status'].map(at);
  return {
    ...sheet, word, freeze: 4, toneAt: status, tone: (r) => ({ Performing: 'go', 'Pass And Watch': 'watch' })[r[status]] ?? 'stop',
    head: [
      [bankName.toUpperCase()], ['TITLE:', 'Portfolio At Risk (Extended)'], ['Financial Date: As At', day(to), '', sum('Performing', 'Performing')],
      ['Product', 'All', '', sum('Pass and Watch', 'Pass And Watch')], ['Account Officer', 'All', '', sum('Substandard', 'Sub Standard')], ['Branch', branch, '', sum('Doubtful', 'Doubtful')], ['', '', '', sum('Lost', 'Lost')]
    ]
  };
}

/** Three sheets: every branch with its officers, branches by risk, officers by risk. */
function monitor(sheet, { to, bankName }) {
  const c = Object.fromEntries(sheet.columns.map((n, i) => [n, i]));
  const keep = sheet.columns.length - 1; // the officer's ID is only for adding up
  const lay = (title, rows) => ({
    title, columns: sheet.columns.slice(0, keep), rows: rows.map((r) => r.slice(0, keep)), freeze: 2, source: MONITOR,
    head: [['PORTFOLIO MONITOR REPORT'], [bankName, title], ['As at', day(to)]],
    groups: [['', 0, 1], ['PORTFOLIO (LAST MONTH)', 2, 3], ['PORTFOLIO (TODAY)', 4, 5], ['GROWTH / DROPOUT', 6, 7], ['RISK', 8, 10], ['ACTUAL DISBURSEMENT', 11, 12], ['DISBURSEMENT TARGET', 13, 14], ['ACHIEVED', 15, 16], ['ARREARS TODAY', 17, 18], ['PAR DETAIL', 19, 21]],
    total: (r) => r[0] === 'Bank' || r[0] === 'Area' || (title === 'Branches and officers' && r[0] === 'Branch'),
    tone: (r) => tone(r[c.Flag]), toneAt: c['Risk status'], word: [0, 1, 2, 3, 4, 5, 7, 8, 10, 11, 12, 18, 19]
  });
  const worst = (a, b) => b[c['PAR %']] - a[c['PAR %']] || b[c['Principal at risk (NGN)']] - a[c['Principal at risk (NGN)']];
  const officers = new Map();
  const add = ['Last month number', 'Last month value (NGN)', 'Today number', 'Today value (NGN)', 'Growth number', 'Growth value (NGN)', 'Disbursed number', 'Disbursed value (NGN)', 'In arrears number', 'Loan arrears (NGN)', 'Principal at risk (NGN)', 'Principal at risk 30 days + (NGN)'].map((n) => c[n]);
  for (const r of sheet.rows.filter((x) => x[0] === 'Officer')) {
    const sofar = officers.get(r[keep]);
    if (!sofar) officers.set(r[keep], [...r]);
    else for (const i of add) sofar[i] = round(Number(sofar[i] ?? 0) + Number(r[i] ?? 0));
  }
  for (const r of officers.values()) {
    const today = Number(r[c['Today value (NGN)']]);
    r[c['PAR %']] = today ? round((100 * r[c['Principal at risk (NGN)']]) / today) : 0;
    r[c['PAR 30 days + %']] = today ? round((100 * r[c['Principal at risk 30 days + (NGN)']]) / today) : 0;
    [r[c.Flag], r[c['Risk status']]] = risk(r[c['PAR %']]);
  }
  return [lay('Branches and officers', sheet.rows), lay('Branches by risk', sheet.rows.filter((r) => r[0] === 'Branch').sort(worst)), lay('Officers by risk', [...officers.values()].sort(worst))];
}

/** Turns a plain report into the sheets to show; every other report stays as it is. */
export const arrange = (sheet, about) => (sheet.failed ? [sheet] : sheet.title === RAW ? [raw(sheet, about)] : sheet.title === MONITOR ? monitor(sheet, about) : [sheet]);
