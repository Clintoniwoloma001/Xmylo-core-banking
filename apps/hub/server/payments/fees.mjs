// Transfer fees. The default is the CBN Guide to Charges by Banks (2020) for NIP transfers: N10 up to N5,000,
// N25 up to N50,000 and N50 above, plus 7.5% VAT on the fee. Bills carry no fee by default. Override with
// XMYLO_FEES, e.g. {"transfer":[{"upTo":5000,"fee":10},{"upTo":null,"fee":25}],"vatRate":0.075,"bill":0}.
export const DEFAULT_FEES = {
  transfer: [
    { upTo: 5_000, fee: 10 },
    { upTo: 50_000, fee: 25 },
    { upTo: null, fee: 50 }
  ],
  vatRate: 0.075,
  bill: 0
};

const round2 = (n) => Math.round(n * 100) / 100;

/** @returns {{ fee: number, vat: number, total: number }} the charge on top of the amount, in naira */
export function feeFor(kind, amount, schedule = DEFAULT_FEES) {
  const base = kind === 'bill' ? Number(schedule.bill ?? 0) : (schedule.transfer.find((band) => band.upTo === null || amount <= band.upTo)?.fee ?? 0);
  const vat = round2(base * (schedule.vatRate ?? 0));
  return { fee: round2(base), vat, total: round2(base + vat) };
}
