// Nigerian banks with their CBN code (what Paystack, Flutterwave, Korapay and Interswitch use for commercial
// banks) and NIBSS NIP institution code (what NIP uses). Check against NIBSS's current institution list
// before going live: codes for microfinance banks and mobile money operators change more often.
export const BANKS = [
  { name: 'Access Bank', cbn: '044', nip: '000014' },
  { name: 'Citibank Nigeria', cbn: '023', nip: '000009' },
  { name: 'Ecobank Nigeria', cbn: '050', nip: '000010' },
  { name: 'Fidelity Bank', cbn: '070', nip: '000007' },
  { name: 'First Bank of Nigeria', cbn: '011', nip: '000016' },
  { name: 'First City Monument Bank', cbn: '214', nip: '000003' },
  { name: 'Globus Bank', cbn: '00103', nip: '000027' },
  { name: 'Guaranty Trust Bank', cbn: '058', nip: '000013' },
  { name: 'Heritage Bank', cbn: '030', nip: '000020' },
  { name: 'Jaiz Bank', cbn: '301', nip: '000006' },
  { name: 'Keystone Bank', cbn: '082', nip: '000002' },
  { name: 'Kuda Microfinance Bank', cbn: '50211', nip: '090267' },
  { name: 'Moniepoint Microfinance Bank', cbn: '50515', nip: '090405' },
  { name: 'OPay', cbn: '999992', nip: '100004' },
  { name: 'PalmPay', cbn: '999991', nip: '100033' },
  { name: 'Polaris Bank', cbn: '076', nip: '000008' },
  { name: 'Providus Bank', cbn: '101', nip: '000023' },
  { name: 'Stanbic IBTC Bank', cbn: '221', nip: '000012' },
  { name: 'Standard Chartered Bank', cbn: '068', nip: '000021' },
  { name: 'Sterling Bank', cbn: '232', nip: '000001' },
  { name: 'SunTrust Bank', cbn: '100', nip: '000022' },
  { name: 'Titan Trust Bank', cbn: '102', nip: '000025' },
  { name: 'Union Bank of Nigeria', cbn: '032', nip: '000018' },
  { name: 'United Bank for Africa', cbn: '033', nip: '000004' },
  { name: 'Unity Bank', cbn: '215', nip: '000011' },
  { name: 'Wema Bank', cbn: '035', nip: '000017' },
  { name: 'Zenith Bank', cbn: '057', nip: '000015' }
];

const norm = (s) => String(s ?? '').toLowerCase().replace(/\b(plc|limited|ltd|nigeria|of|bank|the|microfinance|mfb)\b/g, '').replace(/[^a-z0-9]/g, '');

/** The bank with this code (either kind) or a matching name, or null. */
export function findBank(code, name = null) {
  const c = String(code ?? '');
  return BANKS.find((b) => b.cbn === c || b.nip === c) ?? (name ? BANKS.find((b) => norm(b.name) === norm(name)) ?? null : null);
}

/** Masks all but the last four characters: ••••••1234. */
export const masked = (value) => {
  const s = String(value ?? '');
  return s.length <= 4 ? s : `${'•'.repeat(Math.min(6, s.length - 4))}${s.slice(-4)}`;
};
