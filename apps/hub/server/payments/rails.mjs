// Interbank transfer rails. Every rail answers the same questions:
//   banks()                          -> [{ code, name }]
//   nameEnquiry({ bankCode, accountNumber })            -> { found, accountName, ref? }
//   send(p)                          -> { state: 'successful' | 'pending' | 'failed', providerRef, message, retryElsewhere? }
//   status(p)                        -> { state: 'successful' | 'pending' | 'failed' | 'not_found', message }
//   webhook?(raw, headers)           -> { reference | providerRef, state } or null when the signature is wrong
// where p = { reference, amount (naira), bankCode, accountNumber, accountName, narration, nameEnquiryRef,
//             sender: { name, accountNumber, bvn, kycLevel }, providerRef }.
//
// What each provider's docs say, and what was not confirmed from them, is noted per rail. Test every rail in
// the provider's sandbox before going live.
import { createHash, createHmac, randomInt, timingSafeEqual } from 'node:crypto';
import { BANKS, findBank } from './banks.mjs';
import { RailError, jsonClient } from './http.mjs';

const sameText = (a, b) => {
  const x = Buffer.from(String(a ?? ''));
  const y = Buffer.from(String(b ?? ''));
  return x.length === y.length && timingSafeEqual(x, y);
};
const kobo = (naira) => Math.round(Number(naira) * 100);
const cbnCode = (code) => findBank(code)?.cbn ?? String(code);

/** The refusal is about who is being paid, so every rail would refuse it too. */
export const aboutBeneficiary = (message) => /account|beneficiary|recipient|nuban|invalid bank|dormant|closed|fraud/i.test(String(message ?? '')) && !/settlement account|beneficiary bank not available/i.test(String(message ?? ''));

/** What to do with an error from send(): a refusal about the rail itself may go elsewhere; an unknown outcome never may. */
function sendError(error, rail) {
  if (!(error instanceof RailError)) throw error;
  if (error.kind === 'not_sent') return { state: 'failed', retryElsewhere: true, message: error.message };
  if (error.kind === 'unknown') return { state: 'pending', unsure: true, providerRef: null, message: `${error.message} Checking with ${rail} before doing anything else.` };
  // A duplicate reference means an earlier try of ours reached them: find out what became of it, never send again.
  if (/duplicate|already (been )?(used|exists|processed)/i.test(error.message)) return { state: 'pending', unsure: true, providerRef: null, message: error.message };
  return { state: 'failed', retryElsewhere: !aboutBeneficiary(error.message), message: error.message };
}

// ---------------------------------------------------------------- simulator

const SIM_FIRST = ['Bola', 'Chika', 'Danjuma', 'Efe', 'Funke', 'Gbenga', 'Hadiza', 'Ifeanyi', 'Jumoke', 'Kelechi'];
const SIM_LAST = ['Adewale', 'Bassey', 'Chukwu', 'Dauda', 'Etim', 'Fashola', 'Gambo', 'Hassan', 'Ikpeme', 'Jibril'];

/**
 * No money moves. Account numbers decide the outcome, so every path can be shown:
 *   0000000000 not found at name enquiry; ...9 refused (dormant account); ...8 pending, then successful;
 *   ...7 pending, then failed (and reversed); anything else successful at once.
 */
export function createSimulatorRail() {
  return {
    name: 'simulator',
    label: 'Simulator (no money moves)',
    mode: 'simulator',
    async banks() {
      return BANKS.map((b) => ({ code: b.cbn, name: b.name }));
    },
    async nameEnquiry({ accountNumber }) {
      if (!/^\d{10}$/.test(accountNumber) || accountNumber === '0000000000') return { found: false };
      const n = Number(accountNumber.slice(-6));
      return { found: true, accountName: `${SIM_FIRST[n % 10]} ${SIM_LAST[Math.floor(n / 10) % 10]}`.toUpperCase(), ref: `SIMNE${accountNumber.slice(-4)}${randomInt(1e6)}` };
    },
    async send(p) {
      const last = p.accountNumber.slice(-1);
      if (last === '9') return { state: 'failed', retryElsewhere: false, code: '06', message: "The beneficiary's account is dormant (simulated)." };
      const providerRef = `SIM-${p.reference}`;
      if (last === '8' || last === '7') return { state: 'pending', providerRef, message: 'Waiting for the beneficiary bank (simulated).' };
      return { state: 'successful', providerRef, message: 'Approved (simulated).' };
    },
    async status(p) {
      const last = String(p.accountNumber ?? '').slice(-1);
      if (last === '7') return { state: 'failed', message: 'The beneficiary bank did not credit the account (simulated).' };
      return { state: 'successful', message: 'Approved (simulated).' };
    }
  };
}

// ---------------------------------------------------------------- NIBSS NIP

/** NIP response codes: 00 approved; these mean "not known yet, ask again (TSQ)"; 25 is "no such transfer". */
// 26 and 94 (duplicate) also mean "ask": an earlier try of ours reached the switch.
const NIP_PENDING = new Set(['01', '09', '26', '68', '94', '96', '97']);
/** Final for this beneficiary or amount whichever rail carries it. Any other refusal was not sent, and the next rail may take it. */
const NIP_FINAL = new Set(['06', '07', '08', '13', '34']);
const NIP_MESSAGES = {
  '03': 'Invalid sender', '05': 'Do not honour', '06': 'Dormant account', '07': 'Invalid account', '08': 'Account name mismatch',
  '12': 'Invalid transaction', '13': 'Invalid amount', '16': 'Unknown bank code', '26': 'Duplicate record', '34': 'Suspected fraud',
  '35': 'Contact sending bank', '51': 'Not enough money in the settlement account', '57': 'Transaction not permitted to sender',
  '61': 'Transfer limit exceeded', '63': 'Security violation', '65': 'Exceeds withdrawal frequency', '91': 'Beneficiary bank not available',
  '92': 'Routing error', '94': 'Duplicate transaction'
};

/**
 * NIBSS Instant Payment (NIP), the bank's direct rail. NIBSS publishes the NIP message specification only to
 * member institutions, and the link itself (SOAP with PGP-encrypted payloads over a dedicated connection) is
 * certified by NIBSS. This adapter builds the NIP name enquiry, funds transfer and transaction status query
 * messages (session IDs, originator and beneficiary KYC fields) and sends them as JSON to the bank's NIP
 * connector (XMYLO_NIP_URL), which holds the NIBSS keys and does the SOAP/PGP leg. Without that connector
 * and NIBSS certification this rail stays off.
 * @param {{ url: string, apiKey: string, institutionCode: string, channelCode?: string, fetchImpl?: typeof fetch, now?: () => Date }} options
 */
export function createNip({ url, apiKey, institutionCode, channelCode = '2', fetchImpl = fetch, now = () => new Date() }) {
  if (!/^\d{6}$/.test(institutionCode ?? '')) throw new Error('XMYLO_NIP_INSTITUTION_CODE must be the bank\'s 6-digit NIBSS institution code.');
  const call = jsonClient(fetchImpl, 'NIBSS NIP connector', 60_000);
  const base = url.endsWith('/') ? url : `${url}/`;
  const headers = { Authorization: `Bearer ${apiKey}` };
  /** 30 digits: our institution code, yymmddHHmmss (Lagos time), 12 random digits. */
  const sessionId = () => {
    const t = new Date(now().getTime() + 3_600_000).toISOString().replace(/\D/g, '').slice(2, 14);
    return `${institutionCode}${t}${String(randomInt(1e6)).padStart(6, '0')}${String(randomInt(1e6)).padStart(6, '0')}`;
  };
  const nipCode = (code) => findBank(code)?.nip ?? String(code);
  const outcome = (code, message) =>
    code === '00' ? 'successful' : NIP_PENDING.has(code) ? 'pending' : code === '25' ? 'not_found' : 'failed';

  return {
    name: 'nip',
    label: 'NIBSS NIP',
    mode: 'live',
    async banks() {
      return BANKS.map((b) => ({ code: b.cbn, name: b.name }));
    },
    async nameEnquiry({ bankCode, accountNumber }) {
      const SessionID = sessionId();
      const { data } = await call(new URL('name-enquiry', base), {
        method: 'POST', headers,
        body: { SessionID, DestinationInstitutionCode: nipCode(bankCode), ChannelCode: channelCode, AccountNumber: accountNumber }
      });
      if (data?.ResponseCode !== '00') return { found: false, message: NIP_MESSAGES[data?.ResponseCode] ?? `NIP ${data?.ResponseCode}` };
      return { found: true, accountName: data.AccountName, ref: data.SessionID ?? SessionID, bvn: data.BankVerificationNumber ?? null, kycLevel: data.KYCLevel ?? null };
    },
    async send(p) {
      const SessionID = sessionId();
      try {
        const { data } = await call(new URL('funds-transfer', base), {
          method: 'POST', headers,
          body: {
            SessionID, NameEnquiryRef: p.nameEnquiryRef ?? '', DestinationInstitutionCode: nipCode(p.bankCode), ChannelCode: channelCode,
            BeneficiaryAccountName: p.accountName, BeneficiaryAccountNumber: p.accountNumber,
            BeneficiaryBankVerificationNumber: p.beneficiaryBvn ?? '', BeneficiaryKYCLevel: p.beneficiaryKycLevel ?? '',
            OriginatorAccountName: p.sender.name, OriginatorAccountNumber: p.sender.accountNumber,
            OriginatorBankVerificationNumber: p.sender.bvn ?? '', OriginatorKYCLevel: p.sender.kycLevel ?? '',
            TransactionLocation: '', Narration: p.narration.slice(0, 100), PaymentReference: p.reference, Amount: Number(p.amount).toFixed(2)
          }
        });
        const code = String(data?.ResponseCode ?? '');
        const state = outcome(code);
        return {
          state: state === 'not_found' ? 'failed' : state,
          providerRef: SessionID,
          code,
          retryElsewhere: state === 'failed' && !NIP_FINAL.has(code),
          message: state === 'successful' ? 'Approved' : NIP_MESSAGES[code] ?? `NIP response ${code || 'missing'}`
        };
      } catch (error) {
        const r = sendError(error, 'NIBSS');
        return { ...r, providerRef: r.state === 'pending' ? SessionID : null };
      }
    },
    async status(p) {
      const { data } = await call(new URL('tsq', base), { method: 'POST', headers, body: { SessionID: p.providerRef, SourceInstitutionCode: institutionCode, ChannelCode: channelCode } });
      const code = String(data?.ResponseCode ?? '');
      return { state: outcome(code), code, message: NIP_MESSAGES[code] ?? `NIP response ${code || 'missing'}` };
    }
  };
}

// ---------------------------------------------------------------- NIBSS EasyPay

/**
 * NIBSS EasyPay: name enquiry, funds transfer and status query as JSON over HTTPS with an OAuth
 * client-credentials token, for institutions that reach NIP through NIBSS's hosted API instead of their own link.
 * NIBSS gives its specification only to onboarded institutions and nothing public could be checked, so the
 * paths and field names below are the commonly used `nipservice/v1` ones and are NOT CONFIRMED. Check them
 * against the document NIBSS supplies, in its sandbox, before switching this rail on.
 * @param {{ baseUrl: string, tokenUrl: string, clientId: string, clientSecret: string, institutionCode: string, billerId?: string,
 *           mandateReference?: string, debitAccount: string, debitAccountName: string, fetchImpl?: typeof fetch, now?: () => Date }} options
 */
export function createEasyPay({ baseUrl, tokenUrl, clientId, clientSecret, institutionCode, billerId = '', mandateReference = '', debitAccount, debitAccountName, channelCode = '2', fetchImpl = fetch, now = () => new Date() }) {
  for (const [k, v] of Object.entries({ EASYPAY_BASE_URL: baseUrl, EASYPAY_TOKEN_URL: tokenUrl, EASYPAY_CLIENT_ID: clientId, EASYPAY_CLIENT_SECRET: clientSecret, EASYPAY_DEBIT_ACCOUNT: debitAccount, EASYPAY_DEBIT_ACCOUNT_NAME: debitAccountName })) if (!v) throw new Error(`${k} is not set.`);
  if (!/^\d{6}$/.test(institutionCode ?? '')) throw new Error("EASYPAY_INSTITUTION_CODE must be the bank's 6-digit NIBSS institution code.");
  const call = jsonClient(fetchImpl, 'NIBSS EasyPay', 60_000);
  const u = (path) => new URL(path, baseUrl.endsWith('/') ? baseUrl : `${baseUrl}/`);
  let token = null;
  async function auth() {
    if (!token || token.until <= now().getTime()) {
      let data;
      try {
        ({ data } = await call(new URL(tokenUrl), { method: 'POST', form: { client_id: clientId, client_secret: clientSecret, scope: `${clientId}/.default`, grant_type: 'client_credentials' } }));
      } catch (error) {
        // No token means no payment was sent, whatever went wrong.
        throw new RailError(`NIBSS EasyPay sign-in failed: ${error.message}`, { kind: 'not_sent' });
      }
      if (!data?.access_token) throw new RailError('NIBSS EasyPay gave no access token.', { kind: 'not_sent' });
      token = { value: data.access_token, until: now().getTime() + (Number(data.expires_in ?? 3600) - 60) * 1000 };
    }
    return { Authorization: `Bearer ${token.value}` };
  }
  /** 30 digits: our institution code, yymmddHHmmss (Lagos time), 12 random digits. */
  const transactionId = () => `${institutionCode}${new Date(now().getTime() + 3_600_000).toISOString().replace(/\D/g, '').slice(2, 14)}${String(randomInt(1e6)).padStart(6, '0')}${String(randomInt(1e6)).padStart(6, '0')}`;
  const nipCode = (code) => findBank(code)?.nip ?? String(code);
  const outcome = (code) => (code === '00' ? 'successful' : code === '25' ? 'not_found' : !code || NIP_PENDING.has(code) ? 'pending' : 'failed');
  const say = (code) => (code === '00' ? 'Approved' : NIP_MESSAGES[code] ?? `NIBSS response ${code || 'missing'}`);

  return {
    name: 'easypay',
    label: 'NIBSS EasyPay',
    mode: /test|sandbox|uat/i.test(baseUrl) ? 'sandbox' : 'live',
    async banks() {
      return BANKS.map((b) => ({ code: b.cbn, name: b.name }));
    },
    async nameEnquiry({ bankCode, accountNumber }) {
      const { data } = await call(u('nipservice/v1/nip/nameenquiry'), { method: 'POST', headers: await auth(), body: { accountNumber, channelCode, destinationInstitutionCode: nipCode(bankCode), transactionId: transactionId() } });
      const code = String(data?.responseCode ?? '');
      if (code !== '00') {
        if (NIP_PENDING.has(code) || !code) throw new RailError(`NIBSS EasyPay: ${say(code)}`, { kind: 'unknown' });
        return { found: false, message: say(code) };
      }
      return { found: true, accountName: data.accountName, ref: data.sessionID ?? data.transactionId ?? null, bvn: data.bankVerificationNumber ?? null, kycLevel: data.kycLevel ?? null };
    },
    async send(p) {
      const id = transactionId();
      try {
        const { data } = await call(u('nipservice/v1/nip/fundstransfer'), {
          method: 'POST', headers: await auth(),
          body: {
            transactionId: id, sourceInstitutionCode: institutionCode, destinationInstitutionCode: nipCode(p.bankCode), channelCode: Number(channelCode),
            amount: Number(Number(p.amount).toFixed(2)), nameEnquiryRef: p.nameEnquiryRef ?? '',
            beneficiaryAccountName: p.accountName, beneficiaryAccountNumber: p.accountNumber, beneficiaryBankVerificationNumber: p.beneficiaryBvn ?? '', beneficiaryKYCLevel: Number(p.beneficiaryKycLevel ?? 1),
            originatorAccountName: debitAccountName, originatorAccountNumber: debitAccount, originatorBankVerificationNumber: p.sender?.bvn ?? '', originatorKYCLevel: Number(p.sender?.kycLevel ?? 1),
            originatorNarration: p.narration.slice(0, 100), beneficiaryNarration: `${p.sender?.name ?? ''}: ${p.narration}`.slice(0, 100),
            paymentReference: p.reference, billerId, mandateReferenceNumber: mandateReference, transactionLocation: ''
          }
        });
        const code = String(data?.responseCode ?? '');
        const state = outcome(code);
        return { state: state === 'not_found' ? 'failed' : state, providerRef: id, code, retryElsewhere: state === 'failed' && !NIP_FINAL.has(code), message: say(code) };
      } catch (error) {
        const r = sendError(error, 'NIBSS');
        return { ...r, providerRef: r.state === 'pending' ? id : null };
      }
    },
    async status(p) {
      const { data } = await call(u('nipservice/v1/nip/tsq'), { method: 'POST', headers: await auth(), body: { transactionId: p.providerRef } });
      const code = String(data?.responseCode ?? '');
      return { state: outcome(code), code, message: say(code) };
    }
  };
}

// ---------------------------------------------------------------- Paystack

/**
 * Paystack transfers (api.paystack.co), from Paystack's published OpenAPI spec: GET /bank, GET /bank/resolve,
 * POST /transferrecipient, POST /transfer (amount in kobo), GET /transfer/verify/{reference}. Turn off
 * "confirm transfers with OTP" on the Paystack dashboard, or transfers stop at status "otp".
 * Not confirmed from Paystack's docs (blocked to automated reading): the webhook signature, which this takes
 * to be x-paystack-signature = HMAC-SHA512 of the raw body with the secret key, as Paystack has long documented.
 */
export function createPaystack({ secretKey, baseUrl = 'https://api.paystack.co', fetchImpl = fetch }) {
  if (!secretKey?.startsWith('sk_')) throw new Error('PAYSTACK_SECRET_KEY must be a Paystack secret key (sk_test_... or sk_live_...).');
  const call = jsonClient(fetchImpl, 'Paystack');
  const headers = { Authorization: `Bearer ${secretKey}` };
  const u = (path) => new URL(path, baseUrl);
  const recipients = new Map();
  const state = (s) =>
    s === 'success' ? 'successful' : ['pending', 'processing', 'received', 'queued'].includes(s) ? 'pending' : s === 'otp' ? 'failed' : ['failed', 'reversed', 'abandoned', 'blocked', 'rejected'].includes(s) ? 'failed' : 'pending';

  return {
    name: 'paystack',
    label: 'Paystack',
    mode: secretKey.startsWith('sk_live') ? 'live' : 'sandbox',
    async banks() {
      const out = [];
      let next = null;
      for (let page = 0; page < 6; page++) {
        const { data } = await call(u(`/bank?country=nigeria&currency=NGN&perPage=100&use_cursor=true${next ? `&next=${encodeURIComponent(next)}` : ''}`), { headers });
        for (const b of data?.data ?? []) if (b.active !== false && b.supports_transfer !== false && !b.is_deleted) out.push({ code: String(b.code), name: b.name });
        next = data?.meta?.next;
        if (!next) break;
      }
      return out;
    },
    async nameEnquiry({ bankCode, accountNumber }) {
      try {
        const { data } = await call(u(`/bank/resolve?account_number=${encodeURIComponent(accountNumber)}&bank_code=${encodeURIComponent(cbnCode(bankCode))}`), { headers });
        return data?.data?.account_name ? { found: true, accountName: data.data.account_name } : { found: false };
      } catch (error) {
        if (error instanceof RailError && error.kind === 'refused') return { found: false, message: error.message };
        throw error;
      }
    },
    async send(p) {
      const reference = p.reference.toLowerCase();
      try {
        const key = `${cbnCode(p.bankCode)}|${p.accountNumber}`;
        let recipient = recipients.get(key);
        if (!recipient) {
          const { data } = await call(u('/transferrecipient'), {
            method: 'POST', headers,
            body: { type: 'nuban', name: p.accountName, account_number: p.accountNumber, bank_code: cbnCode(p.bankCode), currency: 'NGN' }
          });
          recipient = data?.data?.recipient_code;
          if (!recipient) return { state: 'failed', retryElsewhere: true, message: 'Paystack did not return a recipient code.' };
          recipients.set(key, recipient);
        }
        const { data } = await call(u('/transfer'), {
          method: 'POST', headers,
          body: { source: 'balance', amount: kobo(p.amount), recipient, reference, reason: p.narration.slice(0, 100), currency: 'NGN' }
        });
        const s = data?.data?.status;
        if (s === 'otp') return { state: 'failed', retryElsewhere: false, providerRef: reference, message: 'Paystack is asking for an OTP: turn off transfer OTP on the Paystack dashboard.' };
        return { state: state(s), providerRef: reference, message: data?.message ?? s };
      } catch (error) {
        if (error instanceof RailError && /duplicate/i.test(error.message)) return { state: 'pending', providerRef: reference, message: 'Paystack already has this reference; checking its status.' };
        const r = sendError(error, 'Paystack');
        return { ...r, providerRef: r.state === 'pending' ? reference : null };
      }
    },
    async status(p) {
      try {
        const { data } = await call(u(`/transfer/verify/${encodeURIComponent(p.providerRef ?? p.reference.toLowerCase())}`), { headers });
        return { state: state(data?.data?.status), message: data?.data?.gateway_response ?? data?.data?.status };
      } catch (error) {
        if (error instanceof RailError && error.status === 404) return { state: 'not_found', message: 'Paystack has no transfer with this reference.' };
        throw error;
      }
    },
    webhook(raw, headers) {
      const expected = createHmac('sha512', secretKey).update(raw).digest('hex');
      if (!sameText(headers['x-paystack-signature'], expected)) return null;
      const body = JSON.parse(raw.toString('utf8'));
      if (!/^transfer\./.test(body?.event ?? '')) return { ignored: true };
      return { providerRef: body.data?.reference, state: body.event === 'transfer.success' ? 'successful' : 'failed' };
    }
  };
}

// ---------------------------------------------------------------- Flutterwave

/**
 * Flutterwave v3 transfers (api.flutterwave.com/v3): GET /banks/NG, POST /accounts/resolve, POST /transfers,
 * GET /transfers/{id}. Paths are from Flutterwave's Node SDK; field names (account_bank, account_number,
 * amount in naira, reference) and the webhook check (the verif-hash header must equal the secret hash set on
 * the dashboard) are Flutterwave's long-standing v3 behaviour but were not confirmed from its current docs,
 * which had moved. Check them in the Flutterwave sandbox.
 */
export function createFlutterwave({ secretKey, secretHash = '', baseUrl = 'https://api.flutterwave.com/v3/', fetchImpl = fetch }) {
  if (!secretKey?.startsWith('FLWSECK')) throw new Error('FLUTTERWAVE_SECRET_KEY must be a Flutterwave secret key (FLWSECK_TEST-... or FLWSECK-...).');
  const call = jsonClient(fetchImpl, 'Flutterwave');
  const headers = { Authorization: `Bearer ${secretKey}` };
  const u = (path) => new URL(path, baseUrl.endsWith('/') ? baseUrl : `${baseUrl}/`);
  const state = (s) => (s === 'SUCCESSFUL' ? 'successful' : s === 'FAILED' ? 'failed' : 'pending');
  return {
    name: 'flutterwave',
    label: 'Flutterwave',
    mode: secretKey.includes('_TEST') ? 'sandbox' : 'live',
    async banks() {
      const { data } = await call(u('banks/NG'), { headers });
      return (data?.data ?? []).map((b) => ({ code: String(b.code), name: b.name }));
    },
    async nameEnquiry({ bankCode, accountNumber }) {
      try {
        const { data } = await call(u('accounts/resolve'), { method: 'POST', headers, body: { account_number: accountNumber, account_bank: cbnCode(bankCode) } });
        return data?.data?.account_name ? { found: true, accountName: data.data.account_name } : { found: false };
      } catch (error) {
        if (error instanceof RailError && error.kind === 'refused') return { found: false, message: error.message };
        throw error;
      }
    },
    async send(p) {
      try {
        const { data } = await call(u('transfers'), {
          method: 'POST', headers,
          body: { account_bank: cbnCode(p.bankCode), account_number: p.accountNumber, amount: Number(p.amount), narration: p.narration.slice(0, 100), currency: 'NGN', debit_currency: 'NGN', reference: p.reference }
        });
        const id = data?.data?.id;
        return { state: state(data?.data?.status), providerRef: id ? String(id) : null, message: data?.message ?? data?.data?.complete_message };
      } catch (error) {
        return sendError(error, 'Flutterwave');
      }
    },
    async status(p) {
      if (!p.providerRef) return { state: 'not_found', message: 'No Flutterwave transfer ID was recorded.' };
      try {
        const { data } = await call(u(`transfers/${encodeURIComponent(p.providerRef)}`), { headers });
        return { state: state(data?.data?.status), message: data?.data?.complete_message ?? data?.data?.status };
      } catch (error) {
        if (error instanceof RailError && error.status === 404) return { state: 'not_found', message: 'Flutterwave has no such transfer.' };
        throw error;
      }
    },
    webhook(raw, headers) {
      if (!secretHash || !sameText(headers['verif-hash'], secretHash)) return null;
      const body = JSON.parse(raw.toString('utf8'));
      if (body?.event !== 'transfer.completed') return { ignored: true };
      return { providerRef: String(body.data?.id ?? ''), reference: body.data?.reference, state: state(body.data?.status) };
    }
  };
}

// ---------------------------------------------------------------- Korapay

/**
 * Korapay payouts (developers.korapay.com): GET /misc/banks?countryCode=NG, POST /misc/banks/resolve,
 * POST /transactions/disburse; webhooks carry x-korapay-signature = HMAC-SHA256 of JSON.stringify(data)
 * with the secret key. Not confirmed from the docs: the Bearer header and the single-payout status path
 * (GET /transactions/{reference}). Korapay asks for a customer email on each payout: the bank's operations
 * address is sent, never the customer's.
 */
export function createKorapay({ secretKey, payoutEmail, baseUrl = 'https://api.korapay.com/merchant/api/v1/', fetchImpl = fetch }) {
  if (!secretKey?.startsWith('sk_')) throw new Error('KORAPAY_SECRET_KEY must be a Korapay secret key (sk_...).');
  const call = jsonClient(fetchImpl, 'Korapay');
  const headers = { Authorization: `Bearer ${secretKey}` };
  const u = (path) => new URL(path, baseUrl.endsWith('/') ? baseUrl : `${baseUrl}/`);
  const state = (s) => (s === 'success' ? 'successful' : s === 'failed' ? 'failed' : 'pending');
  return {
    name: 'korapay',
    label: 'Korapay',
    mode: secretKey.startsWith('sk_test') ? 'sandbox' : 'live',
    async banks() {
      const { data } = await call(u('misc/banks?countryCode=NG'), { headers });
      return (data?.data ?? []).map((b) => ({ code: String(b.code), name: b.name }));
    },
    async nameEnquiry({ bankCode, accountNumber }) {
      try {
        const { data } = await call(u('misc/banks/resolve'), { method: 'POST', headers, body: { bank: cbnCode(bankCode), account: accountNumber, currency: 'NG' } });
        return data?.data?.account_name ? { found: true, accountName: data.data.account_name } : { found: false };
      } catch (error) {
        if (error instanceof RailError && error.kind === 'refused') return { found: false, message: error.message };
        throw error;
      }
    },
    async send(p) {
      try {
        const { data } = await call(u('transactions/disburse'), {
          method: 'POST', headers,
          body: {
            reference: p.reference,
            destination: {
              type: 'bank_account', amount: Number(p.amount), currency: 'NGN', narration: p.narration.slice(0, 100),
              bank_account: { bank: cbnCode(p.bankCode), account: p.accountNumber }, customer: { name: p.accountName, email: payoutEmail }
            }
          }
        });
        return { state: state(data?.data?.status), providerRef: p.reference, message: data?.data?.message ?? data?.message };
      } catch (error) {
        if (error instanceof RailError && /duplicate/i.test(error.message)) return { state: 'pending', providerRef: p.reference, message: 'Korapay already has this reference; checking its status.' };
        const r = sendError(error, 'Korapay');
        return { ...r, providerRef: r.state === 'pending' ? p.reference : null };
      }
    },
    async status(p) {
      try {
        const { data } = await call(u(`transactions/${encodeURIComponent(p.providerRef ?? p.reference)}`), { headers });
        return { state: state(data?.data?.status), message: data?.data?.message ?? data?.data?.status };
      } catch (error) {
        if (error instanceof RailError && (error.status === 404 || /not found/i.test(error.message))) return { state: 'not_found', message: 'Korapay has no payout with this reference.' };
        throw error;
      }
    },
    webhook(raw, headers) {
      const body = JSON.parse(raw.toString('utf8'));
      const expected = createHmac('sha256', secretKey).update(JSON.stringify(body?.data ?? {})).digest('hex');
      if (!sameText(headers['x-korapay-signature'], expected)) return null;
      if (!/^transfer\./.test(body?.event ?? '')) return { ignored: true };
      return { providerRef: body.data?.reference, state: body.event === 'transfer.success' ? 'successful' : 'failed' };
    }
  };
}

// ---------------------------------------------------------------- Interswitch

/** An Interswitch Passport token, kept until shortly before it expires. */
export function interswitchToken({ clientId, secret, passportUrl, fetchImpl }) {
  const call = jsonClient(fetchImpl, 'Interswitch Passport');
  let held = { token: null, until: 0 };
  return async () => {
    if (Date.now() < held.until) return held.token;
    const { data } = await call(passportUrl, {
      method: 'POST',
      headers: { Authorization: `Basic ${Buffer.from(`${clientId}:${secret}`).toString('base64')}` },
      form: { grant_type: 'client_credentials', scope: 'profile' }
    });
    held = { token: data.access_token, until: Date.now() + Math.max(60, Number(data.expires_in ?? 3600) - 120) * 1000 };
    return held.token;
  };
}

/**
 * Interswitch Quickteller "Send Money" (docs.interswitchgroup.com): Passport client-credentials token, GET
 * /configuration/fundstransferbanks, GET /transactions/DoAccountNameInquiry (bankCode and accountId as
 * headers), POST /transactions/TransferFunds (amounts in kobo, MAC = SHA-512 of the amount, currency and
 * payment-method fields), status by GET /Transactions?requestRef=. ResponseCode 90000 is success. Not
 * confirmed from the docs: the live hosts (set XMYLO_INTERSWITCH_BASE_URL and _PASSPORT_URL) and whether the
 * status query covers transfers as well as bills.
 */
export function createInterswitch({ clientId, secret, terminalId, entityCode = 'PBL', baseUrl = 'https://qa.interswitchng.com/quicktellerservice/api/v5/', passportUrl = 'https://passport-sandbox.interswitchng.com/passport/oauth/token', fetchImpl = fetch }) {
  if (!clientId || !secret || !terminalId) throw new Error('Interswitch needs INTERSWITCH_CLIENT_ID, INTERSWITCH_SECRET and INTERSWITCH_TERMINAL_ID.');
  const call = jsonClient(fetchImpl, 'Interswitch');
  const token = interswitchToken({ clientId, secret, passportUrl, fetchImpl });
  const u = (path) => new URL(path, baseUrl.endsWith('/') ? baseUrl : `${baseUrl}/`);
  const headers = async (extra = {}) => ({ Authorization: `Bearer ${await token()}`, TerminalId: terminalId, ...extra });
  const grouping = (d) => String(d?.ResponseCodeGrouping ?? '').toUpperCase();
  return {
    name: 'interswitch',
    label: 'Interswitch',
    mode: /qa\.|sandbox/.test(baseUrl) ? 'sandbox' : 'live',
    async banks() {
      const { data } = await call(u('configuration/fundstransferbanks'), { headers: await headers() });
      return (data?.banks ?? []).map((b) => ({ code: String(b.cbnCode), name: b.bankName }));
    },
    async nameEnquiry({ bankCode, accountNumber }) {
      try {
        const { data } = await call(u('transactions/DoAccountNameInquiry'), { headers: await headers({ bankCode: cbnCode(bankCode), accountId: accountNumber }) });
        return data?.ResponseCode === '90000' && data.AccountName ? { found: true, accountName: data.AccountName } : { found: false, message: data?.ResponseDescription };
      } catch (error) {
        if (error instanceof RailError && error.kind === 'refused') return { found: false, message: error.message };
        throw error;
      }
    },
    async send(p) {
      const amount = String(kobo(p.amount));
      const mac = createHash('sha512').update(`${amount}566CA${amount}566ACNG`).digest('hex');
      const [last, ...others] = String(p.accountName).trim().split(/\s+/).reverse();
      const [sLast, ...sOthers] = String(p.sender.name).trim().split(/\s+/).reverse();
      try {
        const { data } = await call(u('transactions/TransferFunds'), {
          method: 'POST', headers: await headers(),
          body: {
            transferCode: p.reference, mac, initiatingEntityCode: entityCode,
            initiation: { amount, currencyCode: '566', paymentMethodCode: 'CA', channel: '7' },
            termination: { amount, accountReceivable: { accountNumber: p.accountNumber, accountType: '00' }, entityCode: cbnCode(p.bankCode), currencyCode: '566', paymentMethodCode: 'AC', countryCode: 'NG' },
            sender: { phone: '', email: '', lastname: sLast ?? '', othernames: sOthers.reverse().join(' ') },
            beneficiary: { lastname: last ?? '', othernames: others.reverse().join(' ') }
          }
        });
        const g = grouping(data);
        const state = data?.ResponseCode === '90000' || g === 'SUCCESSFUL' ? 'successful' : g === 'FAILED' ? 'failed' : 'pending';
        return { state, providerRef: p.reference, code: data?.ResponseCode, message: data?.ResponseDescription ?? g };
      } catch (error) {
        const r = sendError(error, 'Interswitch');
        return { ...r, providerRef: r.state === 'pending' ? p.reference : null };
      }
    },
    async status(p) {
      const { data } = await call(u(`Transactions?requestRef=${encodeURIComponent(p.providerRef ?? p.reference)}`), { headers: await headers() });
      const s = String(data?.status ?? data?.Status ?? '').toLowerCase();
      if (!s && /not found|no record/i.test(JSON.stringify(data ?? ''))) return { state: 'not_found', message: 'Interswitch has no such transfer.' };
      return { state: s === 'completed' || data?.transactionResponseCode === '90000' ? 'successful' : s === 'failed' || s === 'reversed' ? 'failed' : 'pending', message: s || data?.ResponseDescription };
    }
  };
}
