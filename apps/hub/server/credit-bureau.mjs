// Credit bureau reports for loan decisions, by BVN and with the customer's consent. CreditChek and Dojah each
// answer with all three Nigerian bureaus (CRC, FirstCentral, CreditRegistry) in one call; a simulator answers
// with fictional records for demos. Endpoints are from docs.creditchek.africa and docs.dojah.io (December 2026).
//
// Every answer becomes one summary. Where bureaus disagree the worst figure is used, because lenders do not
// report to every bureau: a default that only one bureau knows about still counts.
import { RailError, jsonClient } from './payments/http.mjs';

export class BureauError extends Error {}

const number = (v) => {
  if (typeof v === 'number') return Number.isFinite(v) ? v : null;
  const n = Number(String(v ?? '').replace(/[^0-9.-]/g, ''));
  return String(v ?? '').trim() && Number.isFinite(n) ? n : null;
};
const LABEL = { crc: 'CRC', first_central: 'FirstCentral', firstcentral: 'FirstCentral', credit_registry: 'CreditRegistry', creditregistry: 'CreditRegistry' };

/** CreditChek and Dojah give the same shape: score.<field> = [{ source, value }]. Dojah may give plain values. */
export function normaliseReport(d, provider) {
  const score = d?.score ?? {};
  const values = (field) => (Array.isArray(score[field]) ? score[field] : score[field] === undefined ? [] : [{ source: null, value: score[field] }]).map((x) => number(x?.value)).filter((n) => n !== null);
  const worst = (field) => (values(field).length ? Math.max(...values(field)) : null);
  const status = Object.entries(d?.bureauStatus ?? score.bureauStatus ?? {});
  const answered = status.filter(([, s]) => /success/i.test(String(s))).map(([b]) => LABEL[b.toLowerCase()] ?? b);
  const performance = d?.loanPerformance ?? score.loanPerformance;
  const facilities = (Array.isArray(performance) ? performance : []).flatMap((x) => (Array.isArray(x?.value) ? x.value.map((l) => ({ ...l, source: x.source })) : x?.loanProvider ? [x] : []));
  return {
    provider,
    bureaus: answered,
    missing: status.filter(([, s]) => !/success/i.test(String(s))).map(([b]) => LABEL[b.toLowerCase()] ?? b),
    name: d?.name ?? null,
    loans: worst('totalNoOfLoans'),
    activeLoans: worst('totalNoOfActiveLoans'),
    delinquent: worst('totalNoOfDelinquentFacilities'),
    overdueAccounts: worst('totalNoOfOverdueAccounts'),
    overdue: worst('totalOverdue'),
    outstanding: worst('totalOutstanding'),
    monthlyInstalments: worst('totalMonthlyInstallment'),
    maxDaysInArrears: worst('maxNoOfDays'),
    facilities: facilities.slice(0, 40).map((l) => ({
      bureau: LABEL[String(l.source ?? '').toLowerCase()] ?? null, lender: l.loanProvider ?? null, amount: number(l.loanAmount), outstanding: number(l.outstandingBalance),
      overdue: number(l.overdueAmount), status: l.status ?? null, performance: l.performanceStatus ?? null
    }))
  };
}

const EMPTY = { bureaus: [], missing: [], name: null, loans: 0, activeLoans: 0, delinquent: 0, overdueAccounts: 0, overdue: 0, outstanding: 0, monthlyInstalments: 0, maxDaysInArrears: 0, facilities: [] };
const noHistory = (provider) => ({ ...EMPTY, provider, noHistory: true });

export function createCreditChek({ secretKey, baseUrl = 'https://api.creditchek.africa/v1/', fetchImpl = fetch }) {
  if (!secretKey) throw new Error('CREDITCHEK_SECRET_KEY is not set.');
  const call = jsonClient(fetchImpl, 'CreditChek', 60_000);
  return {
    name: 'CreditChek',
    mode: 'live',
    async report(bvn) {
      const { data } = await call(new URL(`credit/advanced?bvn=${bvn}`, baseUrl.endsWith('/') ? baseUrl : `${baseUrl}/`), { headers: { token: secretKey }, okStatuses: [404] });
      if (/no credit data/i.test(data?.message ?? '')) return noHistory('CreditChek');
      if (data?.status !== true || !data.data) throw new BureauError(`CreditChek: ${data?.message ?? 'no report'}`);
      return normaliseReport(data.data, 'CreditChek');
    }
  };
}

export function createDojahBureau({ appId, secretKey, baseUrl = 'https://api.dojah.io', fetchImpl = fetch }) {
  if (!appId || !secretKey) throw new Error('DOJAH_APP_ID and DOJAH_SECRET_KEY must both be set.');
  const call = jsonClient(fetchImpl, 'Dojah', 60_000);
  return {
    name: 'Dojah',
    mode: /sandbox/.test(baseUrl) ? 'sandbox' : 'live',
    async report(bvn) {
      const { status, data } = await call(new URL(`/api/v1/credit_bureau?bvn=${bvn}`, baseUrl), { headers: { Authorization: secretKey, AppId: appId }, okStatuses: [404] });
      if (status === 404) return noHistory('Dojah');
      if (!data?.entity) throw new BureauError('Dojah: no report');
      return normaliseReport({ ...data.entity, ...(data.entity.score ?? {}), score: data.entity.score }, 'Dojah');
    }
  };
}

/** Fictional: a BVN ending 9 has a default, ending 8 heavy borrowing, ending 0 no history; anything else a clean record. */
export function createBureauSimulator() {
  return {
    name: 'Simulator',
    mode: 'simulator',
    async report(bvn) {
      const last = String(bvn).slice(-1);
      if (last === '0') return noHistory('Simulator');
      const base = { ...EMPTY, provider: 'Simulator', bureaus: ['CRC', 'FirstCentral', 'CreditRegistry'] };
      const loan = (o) => ({ bureau: 'CRC', lender: 'Sample Lender (test data)', amount: 200_000, outstanding: 60_000, overdue: 0, status: 'Open', performance: 'Performing', ...o });
      if (last === '9') return { ...base, loans: 3, activeLoans: 1, delinquent: 1, overdueAccounts: 1, overdue: 85_000, outstanding: 85_000, monthlyInstalments: 20_000, maxDaysInArrears: 124, facilities: [loan({ outstanding: 85_000, overdue: 85_000, performance: 'Lost' })] };
      if (last === '8') return { ...base, loans: 9, activeLoans: 5, outstanding: 900_000, monthlyInstalments: 140_000, maxDaysInArrears: 12, facilities: [1, 2, 3, 4, 5].map(() => loan({ outstanding: 180_000 })) };
      return { ...base, loans: 2, activeLoans: 1, outstanding: 60_000, monthlyInstalments: 12_000, facilities: [loan({}), loan({ outstanding: 0, status: 'Closed' })] };
    }
  };
}

/** The first provider that answers. "No credit history" is an answer. */
export function createBureaus(providers, log = () => {}) {
  return {
    names: providers.map((p) => p.name),
    mode: providers.every((p) => p.mode === 'simulator') ? 'simulator' : 'live',
    async report(bvn) {
      let last = null;
      for (const p of providers) {
        try {
          return await p.report(bvn);
        } catch (error) {
          if (!(error instanceof RailError || error instanceof BureauError)) throw error;
          last = error;
          log(`credit bureau: ${error.message}`);
        }
      }
      throw new BureauError(`No credit bureau could be reached (${last?.message ?? 'none is set up'}).`);
    }
  };
}
