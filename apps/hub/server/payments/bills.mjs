// Bill payments: airtime, data bundles, electricity and cable TV, through one provider at a time (biller and
// item codes differ between providers, so a payment is not moved to another provider half-way).
//   categories()                         -> [{ id, name }]   ids: airtime, data, electricity, tv
//   billers(category)                    -> [{ id, name, category, customerLabel, validates }]
//   items(billerId)                      -> [{ id, name, amount (naira) | null for any amount }]
//   validate({ billerId, itemId, customerId })      -> { valid, name, message }
//   pay({ reference, billerId, itemId, customerId, amount, phone })  -> { state, providerRef, token, message }
//   status({ reference, providerRef })  -> { state, token, message }
import { createHash } from 'node:crypto';
import { RailError, jsonClient } from './http.mjs';
import { interswitchToken } from './rails.mjs';

/** Not taken by this provider. Another may take it, unless the problem is the customer's own number. */
function refusal(error) {
  if (/duplicate|already (been )?(used|exists|processed)/i.test(error.message)) return { state: 'pending', unsure: true, message: error.message };
  return { state: 'failed', retryElsewhere: error.kind === 'not_sent' || !/customer|meter|smart ?card|phone|invalid number/i.test(error.message), message: error.message };
}

export const CATEGORIES = [
  { id: 'airtime', name: 'Airtime' },
  { id: 'data', name: 'Data bundles' },
  { id: 'electricity', name: 'Electricity' },
  { id: 'tv', name: 'Cable TV' }
];
const LABELS = { airtime: 'Phone number', data: 'Phone number', electricity: 'Meter number', tv: 'Smartcard / IUC number' };

// ---------------------------------------------------------------- simulator

/** Prices here are made up for the simulator and say nothing about real tariffs. */
const SIM = [
  { id: 'sim-mtn-vtu', name: 'MTN airtime', category: 'airtime', items: [{ id: 'any', name: 'Any amount', amount: null }] },
  { id: 'sim-airtel-vtu', name: 'Airtel airtime', category: 'airtime', items: [{ id: 'any', name: 'Any amount', amount: null }] },
  { id: 'sim-glo-vtu', name: 'Glo airtime', category: 'airtime', items: [{ id: 'any', name: 'Any amount', amount: null }] },
  { id: 'sim-9mobile-vtu', name: '9mobile airtime', category: 'airtime', items: [{ id: 'any', name: 'Any amount', amount: null }] },
  { id: 'sim-mtn-data', name: 'MTN data', category: 'data', items: [{ id: '1gb-1d', name: '1GB, 1 day (simulated price)', amount: 350 }, { id: '2gb-7d', name: '2GB, 7 days (simulated price)', amount: 1000 }, { id: '10gb-30d', name: '10GB, 30 days (simulated price)', amount: 4500 }] },
  { id: 'sim-airtel-data', name: 'Airtel data', category: 'data', items: [{ id: '1.5gb-7d', name: '1.5GB, 7 days (simulated price)', amount: 1000 }, { id: '6gb-30d', name: '6GB, 30 days (simulated price)', amount: 2500 }] },
  { id: 'sim-glo-data', name: 'Glo data', category: 'data', items: [{ id: '2.5gb-2d', name: '2.5GB, 2 days (simulated price)', amount: 500 }, { id: '7gb-30d', name: '7GB, 30 days (simulated price)', amount: 2000 }] },
  { id: 'sim-ikedc-pre', name: 'Ikeja Electric prepaid', category: 'electricity', items: [{ id: 'any', name: 'Any amount', amount: null }] },
  { id: 'sim-ikedc-post', name: 'Ikeja Electric postpaid', category: 'electricity', items: [{ id: 'any', name: 'Any amount', amount: null }] },
  { id: 'sim-ekedc-pre', name: 'Eko Electricity prepaid', category: 'electricity', items: [{ id: 'any', name: 'Any amount', amount: null }] },
  { id: 'sim-aedc-pre', name: 'Abuja Electricity prepaid', category: 'electricity', items: [{ id: 'any', name: 'Any amount', amount: null }] },
  { id: 'sim-dstv', name: 'DStv', category: 'tv', items: [{ id: 'padi', name: 'Padi (simulated price)', amount: 4400 }, { id: 'yanga', name: 'Yanga (simulated price)', amount: 6000 }, { id: 'compact', name: 'Compact (simulated price)', amount: 19000 }] },
  { id: 'sim-gotv', name: 'GOtv', category: 'tv', items: [{ id: 'smallie', name: 'Smallie (simulated price)', amount: 1900 }, { id: 'jolli', name: 'Jolli (simulated price)', amount: 5800 }, { id: 'max', name: 'Max (simulated price)', amount: 8500 }] },
  { id: 'sim-startimes', name: 'StarTimes', category: 'tv', items: [{ id: 'basic', name: 'Basic (simulated price)', amount: 4000 }, { id: 'classic', name: 'Classic (simulated price)', amount: 6000 }] }
];
const SIM_NAMES = ['ADEOLA BANJO', 'CHIOMA UZOR', 'MUSA ALIYU', 'NNEKA OBI', 'SEUN AJAYI', 'TERNA IORTYER'];

/**
 * No money moves. Customer numbers decide the outcome: ending in 0 is "not found" at validation, ending in 9
 * fails at payment, anything else succeeds (prepaid meters get a 20-digit token).
 */
export function createBillSimulator() {
  const biller = (id) => SIM.find((b) => b.id === id);
  return {
    name: 'simulator',
    label: 'Simulator (no money moves)',
    mode: 'simulator',
    async categories() {
      return CATEGORIES;
    },
    async billers(category) {
      return SIM.filter((b) => b.category === category).map(({ items: _i, ...b }) => ({ ...b, customerLabel: LABELS[b.category], validates: b.category === 'electricity' || b.category === 'tv' }));
    },
    async items(billerId) {
      return biller(billerId)?.items ?? [];
    },
    async validate({ billerId, customerId }) {
      const b = biller(billerId);
      if (!b) return { valid: false, message: 'Unknown biller.' };
      if (b.category === 'airtime' || b.category === 'data') return { valid: /^0[789][01]\d{8}$/.test(customerId), name: null, message: 'Enter an 11-digit Nigerian mobile number.' };
      if (!/^\d{10,13}$/.test(customerId) || customerId.endsWith('0')) return { valid: false, message: `We couldn't find this ${LABELS[b.category].toLowerCase()} (simulated).` };
      return { valid: true, name: SIM_NAMES[Number(customerId.slice(-3)) % SIM_NAMES.length], message: null };
    },
    async pay({ reference, billerId, customerId }) {
      if (String(customerId).endsWith('9')) return { state: 'failed', message: 'The biller declined this payment (simulated).' };
      const b = biller(billerId);
      const token = b?.id.endsWith('-pre')
        ? createHash('sha256').update(reference).digest('hex').replace(/\D/g, '').padEnd(20, '7').slice(0, 20).replace(/(\d{4})(?=\d)/g, '$1-')
        : null;
      return { state: 'successful', providerRef: `SIMBILL-${reference}`, token, message: 'Paid (simulated).' };
    },
    async status() {
      return { state: 'successful', message: 'Paid (simulated).' };
    }
  };
}

// ---------------------------------------------------------------- Interswitch Quickteller bills

/**
 * Interswitch Quickteller bills (docs.interswitchgroup.com, Quickteller service v5): GET /services/categories,
 * GET /services?categoryId=, GET /services/options?serviceid= (PaymentCode per item), POST
 * /Transactions/validatecustomers, POST /Transactions (amount in kobo, requestReference up to 20 characters),
 * GET /Transactions?requestRef=. ResponseCode 90000 is success; prepaid electricity tokens come back in
 * RechargePIN. Categories are matched to ours by name.
 */
export function createInterswitchBills({ clientId, secret, terminalId, baseUrl = 'https://qa.interswitchng.com/quicktellerservice/api/v5/', passportUrl = 'https://passport-sandbox.interswitchng.com/passport/oauth/token', fetchImpl = fetch }) {
  if (!clientId || !secret || !terminalId) throw new Error('Interswitch needs INTERSWITCH_CLIENT_ID, INTERSWITCH_SECRET and INTERSWITCH_TERMINAL_ID.');
  const call = jsonClient(fetchImpl, 'Interswitch');
  const token = interswitchToken({ clientId, secret, passportUrl, fetchImpl });
  const u = (path) => new URL(path, baseUrl.endsWith('/') ? baseUrl : `${baseUrl}/`);
  const headers = async () => ({ Authorization: `Bearer ${await token()}`, TerminalId: terminalId });
  const WANT = { airtime: /recharge|airtime/i, data: /data/i, electricity: /electric|utilit|power/i, tv: /cable|tv|television/i };
  let catalog = { at: 0, categories: null };

  async function providerCategories() {
    if (catalog.categories && Date.now() - catalog.at < 6 * 3_600_000) return catalog.categories;
    const { data } = await call(u('services/categories'), { headers: await headers() });
    const list = data?.BillerCategories ?? data?.categorys ?? [];
    catalog = { at: Date.now(), categories: list.map((c) => ({ id: String(c.Id ?? c.categoryid), name: String(c.Name ?? c.categoryname) })) };
    return catalog.categories;
  }
  return {
    name: 'interswitch',
    label: 'Interswitch Quickteller',
    mode: /qa\.|sandbox/.test(baseUrl) ? 'sandbox' : 'live',
    async categories() {
      return CATEGORIES;
    },
    async billers(category) {
      const cats = (await providerCategories()).filter((c) => WANT[category]?.test(c.name));
      const out = [];
      for (const c of cats) {
        const { data } = await call(u(`services?categoryId=${encodeURIComponent(c.id)}`), { headers: await headers() });
        for (const group of data?.BillerList?.Category ?? []) {
          for (const b of group.Billers ?? []) out.push({ id: String(b.Id), name: b.Name, category, customerLabel: b.CustomerField1 || LABELS[category], validates: category !== 'airtime' });
        }
      }
      return out;
    },
    async items(billerId) {
      const { data } = await call(u(`services/options?serviceid=${encodeURIComponent(billerId)}`), { headers: await headers() });
      return (data?.PaymentItems ?? []).map((i) => ({ id: String(i.PaymentCode), name: i.Name, amount: i.IsAmountFixed && Number(i.Amount) > 0 ? Number(i.Amount) / 100 : null }));
    },
    async validate({ itemId, customerId }) {
      const { data } = await call(u('Transactions/validatecustomers'), {
        method: 'POST', headers: await headers(),
        body: { customers: [{ PaymentCode: itemId, CustomerId: customerId, WithDetails: true }], TerminalId: terminalId }
      });
      const c = data?.Customers?.[0];
      return c?.ResponseCode === '90000' ? { valid: true, name: c.FullName ?? null } : { valid: false, message: c?.ResponseDescription ?? "We couldn't confirm this customer number." };
    },
    async pay({ reference, itemId, customerId, amount, phone }) {
      try {
        const { data } = await call(u('Transactions'), {
          method: 'POST', headers: await headers(),
          body: { paymentCode: itemId, customerId, customerMobile: phone ?? '', amount: String(Math.round(amount * 100)), requestReference: reference.slice(0, 20) }
        });
        const ok = data?.ResponseCode === '90000';
        const pending = String(data?.ResponseCodeGrouping ?? '').toUpperCase() === 'PENDING';
        return { state: ok ? 'successful' : pending ? 'pending' : 'failed', retryElsewhere: !/customer|meter|smart ?card|phone/i.test(data?.ResponseDescription ?? ''), providerRef: data?.TransactionRef ?? reference.slice(0, 20), token: data?.RechargePIN ?? null, message: data?.ResponseDescription ?? null };
      } catch (error) {
        if (error instanceof RailError && error.kind === 'unknown') return { state: 'pending', unsure: true, providerRef: reference.slice(0, 20), message: error.message };
        if (error instanceof RailError) return refusal(error);
        throw error;
      }
    },
    async status({ reference }) {
      const { data } = await call(u(`Transactions?requestRef=${encodeURIComponent(reference.slice(0, 20))}`), { headers: await headers() });
      const s = String(data?.status ?? '').toLowerCase();
      return { state: s === 'completed' ? 'successful' : s === 'failed' || s === 'reversed' ? 'failed' : 'pending', token: data?.rechargePIN ?? null, message: s };
    }
  };
}

// ---------------------------------------------------------------- Flutterwave bills

/**
 * Flutterwave v3 bills (Nigeria only). From Flutterwave's docs: validate with GET
 * /bill-items/{item_code}/validate?code=&customer=, pay with POST /billers/{biller_code}/items/{item_code}/payment
 * ({ country, customer_id, amount, reference }), tokens in data.recharge_token. Not confirmed from the docs
 * (they had moved): the catalogue paths GET /bills/{category}/billers?country=NG, GET
 * /billers/{biller_code}/items and the status path GET /bills/{reference}. Check in the sandbox.
 */
export function createFlutterwaveBills({ secretKey, baseUrl = 'https://api.flutterwave.com/v3/', fetchImpl = fetch }) {
  if (!secretKey?.startsWith('FLWSECK')) throw new Error('FLUTTERWAVE_SECRET_KEY must be a Flutterwave secret key.');
  const call = jsonClient(fetchImpl, 'Flutterwave');
  const headers = { Authorization: `Bearer ${secretKey}` };
  const u = (path) => new URL(path, baseUrl.endsWith('/') ? baseUrl : `${baseUrl}/`);
  const CODES = { airtime: 'AIRTIME', data: 'MOBILEDATA', electricity: 'UTILITYBILLS', tv: 'CABLEBILLS' };
  const billerOf = new Map(); // item code -> biller code
  return {
    name: 'flutterwave',
    label: 'Flutterwave',
    mode: secretKey.includes('_TEST') ? 'sandbox' : 'live',
    async categories() {
      return CATEGORIES;
    },
    async billers(category) {
      const { data } = await call(u(`bills/${CODES[category]}/billers?country=NG`), { headers });
      return (data?.data ?? []).map((b) => ({ id: String(b.biller_code), name: b.name ?? b.short_name, category, customerLabel: LABELS[category], validates: category !== 'airtime' }));
    },
    async items(billerId) {
      const { data } = await call(u(`billers/${encodeURIComponent(billerId)}/items`), { headers });
      return (data?.data ?? []).map((i) => {
        billerOf.set(String(i.item_code), billerId);
        return { id: String(i.item_code), name: i.name, amount: Number(i.amount) > 0 && !i.is_airtime ? Number(i.amount) : null };
      });
    },
    async validate({ billerId, itemId, customerId }) {
      try {
        const { data } = await call(u(`bill-items/${encodeURIComponent(itemId)}/validate?code=${encodeURIComponent(billerId)}&customer=${encodeURIComponent(customerId)}`), { headers });
        return { valid: true, name: data?.data?.name ?? null };
      } catch (error) {
        if (error instanceof RailError && error.kind === 'refused') return { valid: false, message: error.message };
        throw error;
      }
    },
    async pay({ reference, billerId, itemId, customerId, amount }) {
      try {
        const { data } = await call(u(`billers/${encodeURIComponent(billerId)}/items/${encodeURIComponent(itemId)}/payment`), {
          method: 'POST', headers, body: { country: 'NG', customer_id: customerId, amount: Number(amount), reference }
        });
        return { state: data?.status === 'success' ? 'successful' : 'pending', providerRef: data?.data?.reference ?? reference, token: data?.data?.recharge_token ?? null, message: data?.message ?? null };
      } catch (error) {
        if (error instanceof RailError && error.kind === 'unknown') return { state: 'pending', unsure: true, providerRef: reference, message: error.message };
        if (error instanceof RailError) return refusal(error);
        throw error;
      }
    },
    async status({ reference }) {
      const { data } = await call(u(`bills/${encodeURIComponent(reference)}`), { headers });
      const s = String(data?.data?.status ?? data?.status ?? '').toLowerCase();
      return { state: s === 'success' || s === 'successful' ? 'successful' : s === 'failed' ? 'failed' : 'pending', token: data?.data?.extra ?? data?.data?.recharge_token ?? null, message: s };
    }
  };
}
