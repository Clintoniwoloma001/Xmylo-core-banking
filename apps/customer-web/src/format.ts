const currencyFormats = new Map<string, Intl.NumberFormat>();

export function formatMoney(amount: number, currency = 'NGN'): string {
  let format = currencyFormats.get(currency);
  if (!format) {
    format = new Intl.NumberFormat('en-NG', { style: 'currency', currency, minimumFractionDigits: 2, maximumFractionDigits: 2 });
    currencyFormats.set(currency, format);
  }
  return format.format(amount);
}

/** Splits ₦513,371.73 into ₦513,371 and .73 so the kobo can be set smaller. */
export function moneyParts(amount: number, currency = 'NGN'): { whole: string; fraction: string } {
  const text = formatMoney(amount, currency);
  const i = text.lastIndexOf('.');
  return i === -1 ? { whole: text, fraction: '' } : { whole: text.slice(0, i), fraction: text.slice(i) };
}

/**
 * ISO yyyy-mm-dd read as a calendar date, never shifted by the browser's time zone.
 * A full timestamp (2026-12-12T07:31:41.025Z) is a moment, shown on the browser's own calendar.
 */
export function toDate(iso: string | null | undefined): Date | null {
  if (!iso) return null;
  if (iso.includes('T')) {
    const moment = new Date(iso);
    return Number.isNaN(moment.getTime()) ? null : moment;
  }
  const [y, m, d] = iso.split('-').map(Number);
  return y && m && d ? new Date(y, m - 1, d) : null;
}

const dayFormat = new Intl.DateTimeFormat('en-NG', { day: 'numeric', month: 'short', year: 'numeric' });
const longDayFormat = new Intl.DateTimeFormat('en-NG', { weekday: 'short', day: 'numeric', month: 'long', year: 'numeric' });

export function formatDate(iso: string | null | undefined, long = false): string {
  const date = toDate(iso);
  if (!date) return '—';
  return (long ? longDayFormat : dayFormat).format(date);
}

export function greeting(now = new Date()): string {
  const hour = Number(new Intl.DateTimeFormat('en-GB', { hour: 'numeric', hourCycle: 'h23', timeZone: 'Africa/Lagos' }).format(now));
  if (hour < 12) return 'Good morning';
  if (hour < 17) return 'Good afternoon';
  return 'Good evening';
}

/** Account numbers in groups of three or four, easier to read aloud. */
export function groupDigits(accountNo: string): string {
  return accountNo.length === 10 ? accountNo.replace(/(\d{3})(\d{3})(\d{4})/, '$1 $2 $3') : accountNo.replace(/(\d{3})(?=\d)/g, '$1 ');
}

export function amountInput(value: string): string {
  // Keeps digits and one decimal point with at most two places; commas are display only.
  const cleaned = value.replace(/[^\d.]/g, '');
  const [whole, ...rest] = cleaned.split('.');
  const fraction = rest.join('').slice(0, 2);
  const trimmed = whole.replace(/^0+(?=\d)/, '').slice(0, 12);
  return rest.length ? `${trimmed || '0'}.${fraction}` : trimmed;
}

export function withCommas(value: string): string {
  if (!value) return '';
  const [whole, fraction] = value.split('.');
  const grouped = whole.replace(/\B(?=(\d{3})+(?!\d))/g, ',');
  return fraction === undefined ? grouped : `${grouped}.${fraction}`;
}

export function csvCell(value: string | number): string {
  const s = String(value);
  // Leading = + - @ would make spreadsheet apps run the cell as a formula.
  const safe = /^[=+\-@\t\r]/.test(s) && typeof value !== 'number' ? `'${s}` : s;
  return /[",\n]/.test(safe) ? `"${safe.replace(/"/g, '""')}"` : safe;
}
