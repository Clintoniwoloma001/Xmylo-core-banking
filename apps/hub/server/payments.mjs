// Interbank transfers and bill payments, end to end:
//   1. checks: the account is the customer's (or theirs to operate under a mandate), name enquiry, KYC-tier
//      and daily limits from the compliance service, enough money for the amount and the fee;
//   2. Fineract: the fee is added as a charge due today, the amount is debited (payment type "NIP outward" or
//      "Bills payment", which posts to the settlement GL account);
//   3. the rail (or bill provider) is asked to pay;
//      A rail that clearly did not send it is followed by the next one, until one takes it (router.mjs). That also
//      holds when a rail first accepts and reports the failure within REROUTE_WINDOW_MS;
//   4. paid: the fee is collected and the limit use confirmed. No rail sent it: the debit is reversed at once and
//      the fee dropped. Unknown: the money stays on hold while the payment is queried on the same rail (TSQ).
// Each rail is written down before it is asked, so a crash mid-send leads to a query, never to a refund or a
// second send. One payment is worked on by one caller at a time (exclusive), whatever arrives together.
// A request ID makes each payment happen once however often it is sent.
import { randomUUID } from 'node:crypto';
import { ClientError, invalid } from './errors.mjs';
import { feeFor, DEFAULT_FEES } from './payments/fees.mjs';
import { aboutBeneficiary } from './payments/rails.mjs';
import { CoreError } from '../../compliance/server/core.mjs';

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;
const NUBAN = /^\d{10}$/;
const naira = (n) => `₦${Number(n).toLocaleString('en-NG', { minimumFractionDigits: 2, maximumFractionDigits: 2 })}`;
const round2 = (n) => Math.round(n * 100) / 100;
/** After this long the customer is refunded instead: money sent out of the blue later would surprise them. */
const REROUTE_WINDOW_MS = 15 * 60_000;
const CHECK_DELAYS_MS = [20_000, 40_000, 60_000, 120_000, 300_000, 600_000, 1_800_000];

export const STATUS_TEXT = {
  created: 'Starting',
  debited: 'Sending',
  sending: 'Sending',
  pending: 'Waiting for the other bank to confirm',
  successful: 'Successful',
  failed: 'Not sent: no money left your account',
  reversing: 'Not sent: your money is on its way back',
  reversed: 'Failed: the money is back in your account',
  needs_review: 'Being checked by our payments team'
};

/**
 * @param {{ ledger: ReturnType<typeof import('./ledger.mjs').createLedger>, compliance: ReturnType<typeof import('./compliance-client.mjs').createComplianceClient>,
 *           router: ReturnType<typeof import('./payments/router.mjs').createRouter>, bills: object, store: ReturnType<typeof import('./store.mjs').openStore>,
 *           ownBank: { code: string, name: string }, fees?: typeof DEFAULT_FEES, log?: (l: string) => void, now?: () => number }} deps
 */
export function createPayments({ ledger, compliance, router, bills, store, ownBank, fees = DEFAULT_FEES, log = () => {}, now = () => Date.now() }) {
  const nameChecks = new Map(); // `${bank}|${account}` -> { accountName, ref, at }

  /** Core banking did not give a clear answer: it may or may not have done what was asked. */
  const unclear = (error) => !(error instanceof CoreError) || error.status >= 500;

  const working = new Map();
  /** Runs work on one payment after anything already running on it, with a fresh copy of the record. */
  async function exclusive(id, work) {
    const before = working.get(id) ?? Promise.resolve();
    const mine = before.catch(() => {}).then(() => work(store.payment(id)));
    working.set(id, mine);
    try {
      return await mine;
    } finally {
      if (working.get(id) === mine) working.delete(id);
    }
  }

  const reference = () => {
    const d = new Date(now() + 3_600_000).toISOString().slice(2, 10).replace(/-/g, '');
    return `XMY${d}${String(store.next(`ref-${d}`)).padStart(6, '0')}`;
  };

  function view(p) {
    if (!p) return null;
    const d = p.detail ?? {};
    return {
      reference: p.id,
      kind: p.kind,
      status: p.status === 'reversing' ? 'pending' : p.status,
      statusText: STATUS_TEXT[p.status] ?? p.status,
      amount: p.amount,
      fee: p.fee,
      total: round2(p.amount + p.fee),
      currency: 'NGN',
      date: new Date(p.createdAt).toISOString(),
      narration: d.narration ?? '',
      from: { accountNo: d.fromAccountNo ?? null },
      to: p.kind === 'transfer' ? { name: d.accountName, bank: d.bankName, accountNo: d.accountNumber } : { biller: d.billerName, item: d.itemName, customerId: d.customerId, customerName: d.customerName ?? null },
      token: d.token ?? null,
      message: d.message ?? null,
      via: d.railLabel ?? null
    };
  }

  /** For the payments team: which providers were asked, what each said, and any decision waiting for a second person. */
  const staffView = (p) => ({ ...view(p), status: p.status, provider: p.provider, attempts: p.detail?.attempts ?? [], proposal: p.detail?.proposal ?? null, conflict: p.detail?.conflict ?? null });

  // -------- checks shared by transfers and bills

  async function sourceAccount({ clientId, accountId, mandate }) {
    let account;
    try {
      account = await ledger.account(accountId);
    } catch {
      throw invalid('Choose one of your accounts to pay from.', 'fromAccountId');
    }
    const allowed = mandate ? mandate.accountId === account.id : account.clientId === clientId;
    if (!allowed) throw invalid('Choose one of your accounts to pay from.', 'fromAccountId');
    if (!account.active) throw new ClientError(409, 'This account is not active.', { code: 'ACCOUNT_INACTIVE' });
    if (account.debitBlocked) throw new ClientError(409, 'Payments out of this account are blocked. Please contact your branch.', { code: 'ACCOUNT_BLOCKED' });
    return account;
  }

  async function checkLimits({ limitsClientId, kind, amount, actor, livenessId = null, livenessClientId = null, activatedAt = null }) {
    const verdict = await compliance.assess({ clientId: limitsClientId, kind, amount, actor, livenessId, ...(livenessClientId ? { livenessClientId } : {}), activatedAt });
    if (verdict.decision !== 'allow') throw new ClientError(verdict.decision === 'hold' ? 409 : 422, verdict.message, { code: verdict.code ?? 'NOT_ALLOWED', extra: { limits: verdict.limits ?? null } });
    return verdict;
  }

  // -------- name enquiry

  async function nameEnquiry({ bankCode, accountNumber }) {
    if (bankCode === ownBank.code) {
      if (!/^\d{6,12}$/.test(String(accountNumber ?? ''))) throw invalid('Enter the account number.', 'accountNumber');
      const own = await ledger.findAccount(accountNumber);
      if (!own) throw new ClientError(404, `We couldn't find this account at ${ownBank.name}. Check the number.`, { code: 'ACCOUNT_NOT_FOUND', field: 'accountNumber' });
      return { accountName: own.clientName.toUpperCase(), bankName: ownBank.name, bankCode, accountNumber, internal: true };
    }
    if (!NUBAN.test(String(accountNumber ?? ''))) throw invalid('Account numbers have 10 digits.', 'accountNumber');
    const bank = (await router.banks()).find((b) => b.code === bankCode);
    if (!bank) throw invalid('Choose the bank.', 'bankCode');
    const key = `${bankCode}|${accountNumber}`;
    const cached = nameChecks.get(key);
    if (cached && now() - cached.at < 10 * 60_000) return { accountName: cached.accountName, bankName: bank.name, bankCode, accountNumber };
    const answer = await router.nameEnquiry({ bankCode, accountNumber }).catch((error) => {
      throw new ClientError(503, "We couldn't reach the other bank to confirm the name. Please try again in a minute.", { code: 'NAME_ENQUIRY_UNAVAILABLE', extra: { cause: error.message } });
    });
    if (!answer.found) throw new ClientError(404, `We couldn't find this account at ${bank.name}. Check the number and the bank.`, { code: 'ACCOUNT_NOT_FOUND', field: 'accountNumber' });
    nameChecks.set(key, { accountName: answer.accountName, ref: answer.ref ?? null, at: now() });
    if (nameChecks.size > 5000) nameChecks.delete(nameChecks.keys().next().value);
    return { accountName: answer.accountName, bankName: bank.name, bankCode, accountNumber };
  }

  // -------- settling

  async function settle(p, answer) {
    const d = { ...p.detail };
    if (d.feeChargeId && !d.feePaid && p.fee > 0) {
      try {
        await ledger.payFee(p.accountId, d.feeChargeId, p.fee);
        d.feePaid = true;
      } catch (error) {
        d.feeProblem = error.message; // stays on the account as a charge due; staff can see it
        log(`payment ${p.id}: fee not collected: ${error.message}`);
      }
    }
    if (d.assessmentId) await compliance.confirm(d.assessmentId, { reference: p.id }).catch((error) => log(`payment ${p.id}: limit confirm failed: ${error.message}`));
    d.message = answer?.message ?? null;
    if (answer?.token) d.token = answer.token;
    store.audit('payment_successful', { clientId: p.clientId, detail: { reference: p.id, rail: p.provider } });
    return store.updatePayment(p.id, { status: 'successful', detail: d, nextCheckAt: null });
  }

  /** Gives the money back now. When Fineract is not answering, the refund is on record and tried again until it is done. */
  async function refund(p, answer) {
    const tries = (p.detail.refundTries ?? 0) + 1;
    const detail = { ...p.detail, refundTries: tries, message: answer?.message ?? p.detail.message ?? null };
    const marked = store.updatePayment(p.id, { status: 'reversing', detail, nextCheckAt: now() + Math.min(600_000, 30_000 * 2 ** (tries - 1)) });
    try {
      return await unwind(marked, answer);
    } catch (error) {
      log(`${tries >= 6 ? 'ALERT ' : ''}payment ${p.id}: refund not finished, trying again: ${error.message}`);
      if (tries === 1 || tries === 6) store.audit('payment_refund_delayed', { clientId: p.clientId, detail: { reference: p.id, why: error.message } });
      return store.payment(p.id);
    }
  }

  async function unwind(p, answer, status = 'reversed') {
    const d = { ...p.detail };
    if (d.debitUnknown && !d.debitId) {
      d.debitId = await ledger.findDebit(p.accountId, p.id);
      // A slow debit may still land. Keep looking for ten minutes before deciding that nothing was taken.
      if (!d.debitId && now() - p.createdAt < 10 * 60_000) throw new Error('the debit is not visible yet');
      delete d.debitUnknown;
    }
    if (d.debitId && !d.reversedAt) {
      await ledger.reverse(p.accountId, d.debitId);
      d.reversedAt = now();
    }
    if (d.feeChargeId && !d.feeDropped && !d.feePaid) {
      await ledger.dropFee(p.accountId, d.feeChargeId).catch((error) => {
        if (unclear(error)) throw error; // tried again with the refund; a fee must not stay on a payment that was not made
        log(`ALERT payment ${p.id}: fee not dropped, remove it by hand: ${error.message}`);
      });
      d.feeDropped = true;
    }
    if (d.assessmentId) await compliance.release(d.assessmentId).catch(() => {});
    d.message = answer?.message ?? d.message ?? null;
    store.audit(`payment_${status}`, { clientId: p.clientId, detail: { reference: p.id, rail: p.provider, why: d.message } });
    return store.updatePayment(p.id, { status: d.debitId ? status : 'failed', detail: d, nextCheckAt: null });
  }

  async function afterSend(p, answer) {
    const d = { ...p.detail, railLabel: (p.kind === 'bill' ? bills.labelOf(answer.rail) : router.rail(answer.rail)?.label) ?? answer.rail ?? null, attempts: [...(p.detail.attempts ?? []), ...(answer.attempts ?? [])] };
    if (answer.token) d.token = answer.token;
    let current = store.updatePayment(p.id, { provider: answer.rail ?? p.provider ?? null, providerRef: answer.providerRef ?? null, detail: d });
    if (answer.state === 'successful') return settle(current, answer);
    if (answer.state === 'failed') return refund(current, answer);
    d.message = answer.message ?? null;
    return store.updatePayment(p.id, { status: 'pending', detail: d, nextCheckAt: now() + CHECK_DELAYS_MS[0] });
  }

  // -------- transfers to other banks

  /**
   * @param {{ requestId: string, clientId: number, accountId: number, bankCode: string, accountNumber: string, amount: number,
   *           narration?: string, actor?: string, mandate?: object, requestKey?: string, limitsClientId?: number, senderName?: string }} q
   */
  async function transfer(q) {
    if (!q.requestKey && !UUID.test(String(q.requestId ?? ''))) throw invalid('This transfer is missing its reference. Reload the page and try again.');
    const amount = round2(Number(q.amount));
    if (!(amount >= 1 && amount <= 1e9)) throw invalid('Enter an amount of at least ₦1.', 'amount');
    const narration = String(q.narration ?? '').trim().slice(0, 100);
    const requestKey = q.requestKey ?? `transfer:${q.clientId}:${String(q.requestId).toLowerCase()}`;
    const existing = store.paymentByRequestKey(requestKey);
    if (existing) return view(existing);

    const account = await sourceAccount(q);
    if (q.bankCode === ownBank.code) throw invalid(`For ${ownBank.name} accounts, use "To a beneficiary" or your own accounts.`, 'bankCode');
    const payee = await nameEnquiry(q);
    const charge = feeFor('transfer', amount, fees);
    if (account.available < amount + charge.total) {
      throw new ClientError(422, `Not enough money in this account. You need ${naira(amount + charge.total)} including the ${naira(charge.total)} fee; ${naira(account.available)} is available.`, { code: 'INSUFFICIENT_FUNDS', field: 'amount' });
    }
    const verdict = await checkLimits({ limitsClientId: q.limitsClientId ?? account.clientId, kind: 'external', amount, actor: q.actor, livenessId: q.livenessId, livenessClientId: q.livenessClientId, activatedAt: q.activatedAt });
    const id = reference();
    const { payment, created } = store.createPayment({
      id, kind: 'transfer', clientId: q.clientId, accountId: account.id, requestKey, amount, fee: charge.total, status: 'created',
      detail: {
        requestKey, bankCode: payee.bankCode, bankName: payee.bankName, accountNumber: payee.accountNumber, accountName: payee.accountName,
        nameEnquiryRef: nameChecks.get(`${payee.bankCode}|${payee.accountNumber}`)?.ref ?? null, narration, fee: charge, assessmentId: verdict.assessmentId,
        fromAccountNo: account.accountNo, senderName: q.senderName ?? account.clientName, initiatedBy: q.actor ?? null, instructionId: q.instructionId ?? null
      }
    });
    if (!created) {
      if (verdict.assessmentId) await compliance.release(verdict.assessmentId).catch(() => {});
      return view(payment);
    }
    return exclusive(payment.id, send);
  }

  /** Asks the rails (or bill providers) not used yet for this payment, one after another. */
  async function dispatch(p) {
    const d = p.detail;
    const tried = d.tried ?? [];
    const before = async (rail) => {
      const cur = store.payment(p.id);
      store.updatePayment(p.id, { status: 'sending', provider: rail, providerRef: null, detail: { ...cur.detail, tried: [...(cur.detail.tried ?? []), rail] }, nextCheckAt: now() + 120_000 });
    };
    const answer = p.kind === 'transfer'
      ? await router.send({
          reference: p.id, amount: p.amount, bankCode: d.bankCode, accountNumber: d.accountNumber, accountName: d.accountName,
          narration: d.narration || `Transfer from ${d.senderName}`, nameEnquiryRef: d.nameEnquiryRef,
          sender: { name: d.senderName, accountNumber: d.fromAccountNo }
        }, { before, tried })
      : await bills.pay({
          reference: p.id, billerId: d.billerId, itemId: d.itemId, customerId: d.customerId, amount: p.amount, phone: d.phone,
          category: d.category, billerName: d.billerName, itemName: d.itemName, openAmount: d.openAmount
        }, { before, tried });
    return afterSend(store.payment(p.id), answer);
  }

  async function send(payment) {
    let p = payment;
    const d = { ...p.detail };
    try {
      if (p.fee > 0) d.feeChargeId = await ledger.addFee(p.accountId, p.fee);
      // On record before the debit: if the answer is lost, the debit is looked up by this payment's reference.
      store.updatePayment(p.id, { detail: { ...d, debitUnknown: true }, nextCheckAt: now() + 120_000 });
      d.debitId = await ledger.debit(p.accountId, {
        amount: p.amount,
        kind: p.kind,
        reference: p.id,
        note: p.kind === 'transfer' ? `Transfer to ${d.accountName}, ${d.bankName} ${d.accountNumber}. ${d.narration}` : `${d.billerName} ${d.itemName} for ${d.customerId}`
      });
    } catch (error) {
      if (unclear(error) && store.payment(p.id).detail.debitUnknown) {
        // Fineract did not answer: the money may or may not have been taken. Nothing was sent, so any debit is returned.
        log(`payment ${p.id}: debit outcome unknown: ${error.message}`);
        return view(store.updatePayment(p.id, { status: 'reversing', detail: { ...d, debitUnknown: true, message: 'The payment was not sent. If the money was taken from your account, it is being returned.' }, nextCheckAt: now() + 120_000 }));
      }
      if (d.feeChargeId) await ledger.dropFee(p.accountId, d.feeChargeId).catch(() => {});
      if (d.assessmentId) await compliance.release(d.assessmentId).catch(() => {});
      d.message = /insufficient|balance/i.test(error.message) ? 'Not enough money in this account.' : 'We could not take the money from your account, so nothing was sent.';
      log(`payment ${p.id}: debit failed: ${error.message}`);
      store.updatePayment(p.id, { status: 'failed', detail: d, nextCheckAt: null });
      throw new ClientError(422, d.message, { code: 'DEBIT_FAILED' });
    }
    p = store.updatePayment(p.id, { status: 'debited', detail: d, nextCheckAt: now() + 120_000 }); // picked up again if the hub stops here
    store.audit('payment_debited', { clientId: p.clientId, detail: { reference: p.id, kind: p.kind, amount: p.amount } });
    return view(await dispatch(p));
  }

  // -------- bills

  async function billCatalog(category, billerId) {
    if (!billerId) return { billers: await bills.billers(category) };
    return { items: await bills.items(billerId) };
  }

  async function validateBill({ category, billerId, itemId, customerId }) {
    const billers = await bills.billers(category);
    const biller = billers.find((b) => b.id === billerId);
    if (!biller) throw invalid('Choose who to pay.', 'billerId');
    const id = String(customerId ?? '').replace(/\s+/g, '');
    if (!/^[0-9A-Za-z-]{6,20}$/.test(id)) throw invalid(`Enter the ${biller.customerLabel.toLowerCase()}.`, 'customerId');
    if (!biller.validates && !/^0[789][01]\d{8}$/.test(id) && (category === 'airtime' || category === 'data')) throw invalid('Enter an 11-digit Nigerian mobile number.', 'customerId');
    const check = biller.validates ? await bills.validate({ billerId, itemId, customerId: id }) : { valid: true, name: null };
    if (!check.valid) throw new ClientError(404, check.message ?? `We couldn't confirm this ${biller.customerLabel.toLowerCase()}.`, { code: 'CUSTOMER_NOT_FOUND', field: 'customerId' });
    return { biller, customerId: id, customerName: check.name ?? null };
  }

  async function payBill(q) {
    if (!UUID.test(String(q.requestId ?? ''))) throw invalid('This payment is missing its reference. Reload the page and try again.');
    const requestKey = `bill:${q.clientId}:${String(q.requestId).toLowerCase()}`;
    const existing = store.paymentByRequestKey(requestKey);
    if (existing) return view(existing);
    const { biller, customerId, customerName } = await validateBill(q);
    const item = (await bills.items(biller.id)).find((i) => i.id === q.itemId);
    if (!item) throw invalid('Choose what to buy.', 'itemId');
    const amount = round2(item.amount ?? Number(q.amount));
    if (!(amount >= 50 && amount <= 500_000)) throw invalid('Enter an amount between ₦50 and ₦500,000.', 'amount');
    const account = await sourceAccount(q);
    const charge = feeFor('bill', amount, fees);
    if (account.available < amount + charge.total) throw new ClientError(422, `Not enough money in this account: ${naira(account.available)} is available.`, { code: 'INSUFFICIENT_FUNDS', field: 'amount' });
    const verdict = await checkLimits({ limitsClientId: account.clientId, kind: 'bill', amount, actor: q.actor, livenessId: q.livenessId, activatedAt: q.activatedAt });
    const { payment, created } = store.createPayment({
      id: reference(), kind: 'bill', clientId: q.clientId, accountId: account.id, requestKey, amount, fee: charge.total, status: 'created',
      detail: { requestKey, category: q.category, billerId: biller.id, billerName: biller.name, itemId: item.id, itemName: item.name, customerId, customerName, phone: q.phone ?? null, fee: charge, assessmentId: verdict.assessmentId, openAmount: item.amount === null, fromAccountNo: account.accountNo, narration: `${biller.name}: ${item.name}` }
    });
    if (!created) {
      if (verdict.assessmentId) await compliance.release(verdict.assessmentId).catch(() => {});
      return view(payment);
    }
    return exclusive(payment.id, send);
  }

  // -------- incoming transfers (NIP inward credits, from the NIP connector or a provider's virtual account)

  async function inward({ sessionId, accountNo, amount, senderName, senderBank, narration }) {
    const requestKey = `inward:${sessionId}`;
    const account = await ledger.findAccount(accountNo);
    if (!account) throw new ClientError(404, 'No such account.', { code: '07' });
    const id = reference();
    const { payment, created } = store.createPayment({
      id, kind: 'inward', clientId: account.clientId ?? 0, accountId: account.id, requestKey, amount: round2(amount), fee: 0, status: 'created',
      detail: { requestKey, senderName, senderBank, narration: String(narration ?? '').slice(0, 100), sessionId }
    });
    if (!created) return { reference: payment.id, status: payment.status, duplicate: true };
    try {
      const standing = account.clientId ? await compliance.standing(account.clientId) : null;
      if (standing?.maxBalance != null) {
        const now_ = await ledger.account(account.id);
        if (now_.balance + amount > standing.maxBalance) {
          store.updatePayment(id, { status: 'failed', detail: { ...payment.detail, message: `Would exceed the ${standing.tier} balance limit` } });
          return { reference: id, status: 'failed', code: '61', message: `Credit would exceed the account's ${standing.tier} maximum balance.` };
        }
      }
      const txId = await ledger.credit(account.id, { amount: round2(amount), reference: sessionId, note: `Transfer from ${senderName}, ${senderBank}. ${narration ?? ''}` });
      store.updatePayment(id, { status: 'successful', detail: { ...payment.detail, creditId: txId } });
      store.audit('inward_credited', { clientId: account.clientId, detail: { reference: id, amount } });
      return { reference: id, status: 'successful', code: '00' };
    } catch (error) {
      // No answer from Fineract: the credit may have been posted, so a person checks before anyone tries again.
      store.updatePayment(id, { status: unclear(error) ? 'needs_review' : 'failed', detail: { ...payment.detail, message: error.message } });
      throw error;
    }
  }

  // -------- pending payments (TSQ) and webhooks

  const check = (id) => exclusive(id, checkNow);

  async function checkNow(p) {
    if (p.status === 'reversing' || (p.status === 'created' && p.detail.debitUnknown)) return refund(p, null);
    if (!['pending', 'debited', 'sending'].includes(p.status)) return p;
    const age = now() - p.createdAt;
    if (p.status === 'debited' && !p.provider) {
      // The hub stopped between the debit and the send: nothing reached a rail.
      return refund(p, { message: 'The payment was interrupted before it was sent; the money is back.' });
    }
    let answer;
    try {
      const q = { reference: p.id, providerRef: p.providerRef, accountNumber: p.detail.accountNumber };
      answer = p.kind === 'bill' ? await bills.status(p.provider, q) : await router.status(p.provider, q);
    } catch (error) {
      answer = { state: 'pending', message: `Status query failed: ${error.message}` };
    }
    if (answer.state === 'successful') return settle(p, answer);
    if (answer.state === 'failed') {
      store.audit('payment_not_sent', { clientId: p.clientId, detail: { reference: p.id, rail: p.provider, why: answer.message ?? null } });
      // The rail confirms it did not go: the next rail gets it, unless the beneficiary is the problem or it is too late.
      if (age < REROUTE_WINDOW_MS && !aboutBeneficiary(answer.message)) {
        return dispatch(store.updatePayment(p.id, { detail: { ...p.detail, attempts: [...(p.detail.attempts ?? []), { rail: p.provider, state: 'failed', message: answer.message ?? null }] } }));
      }
      return refund(p, answer);
    }
    const tries = (p.detail.checks ?? 0) + 1;
    const d = { ...p.detail, checks: tries, message: answer.message ?? p.detail.message };
    if (answer.state === 'not_found' && age > 30 * 60_000) {
      // No record at the rail after half an hour. Only rails that are queried by our own reference can be
      // trusted to say "it never happened"; otherwise a person must reconcile it.
      if (p.providerRef || p.provider === 'simulator') return refund(p, { message: 'The other bank has no record of this transfer, so it was reversed.' });
      return store.updatePayment(p.id, { status: 'needs_review', detail: d, nextCheckAt: null });
    }
    if (age > 24 * 3_600_000) {
      store.audit('payment_needs_review', { clientId: p.clientId, detail: { reference: p.id, rail: p.provider } });
      return store.updatePayment(p.id, { status: 'needs_review', detail: d, nextCheckAt: null });
    }
    return store.updatePayment(p.id, { status: 'pending', detail: d, nextCheckAt: now() + CHECK_DELAYS_MS[Math.min(tries, CHECK_DELAYS_MS.length - 1)] });
  }

  async function checkDue() {
    let done = 0;
    for (const p of store.paymentsDue(now())) {
      try {
        await check(p.id);
        done++;
      } catch (error) {
        log(`payment ${p.id}: check failed: ${error.message}`);
        store.updatePayment(p.id, { nextCheckAt: now() + 120_000 });
      }
    }
    return done;
  }

  /** A rail says it paid after telling us it had not: the money may be out twice, so the payments team is told at once. */
  function conflicting(p, railName) {
    if (!['reversed', 'reversing', 'failed'].includes(p.status) && !(p.provider && p.provider !== railName)) return false;
    const settled = ['reversed', 'failed', 'successful'].includes(p.status);
    log(`ALERT payment ${p.id}: ${railName} reports success, but it is ${p.status} (${p.provider ?? 'no rail'})`);
    store.audit('payment_conflict', { clientId: p.clientId, detail: { reference: p.id, rail: railName, was: p.status } });
    store.updatePayment(p.id, { ...(settled ? { status: 'needs_review', nextCheckAt: null } : {}), detail: { ...p.detail, conflict: { rail: railName, was: p.status, at: now() } } });
    return true;
  }

  /** A provider's notification. The signature is checked, then the status is asked again before money moves. */
  async function webhook(railName, raw, headers) {
    const rail = router.rail(railName);
    if (!rail?.webhook) throw new ClientError(404, 'Unknown provider.');
    let event;
    try {
      event = rail.webhook(raw, headers);
    } catch {
      throw new ClientError(400, 'Unreadable notification.');
    }
    if (!event) throw new ClientError(401, 'Signature does not match.');
    if (event.ignored) return { ok: true, ignored: true };
    const p = (event.providerRef && store.paymentByProviderRef(railName, event.providerRef)) || (event.reference && store.payment(event.reference)) || (event.providerRef && store.payment(String(event.providerRef).toUpperCase()));
    if (!p) return { ok: true, unknown: true };
    store.audit('payment_webhook', { clientId: p.clientId, detail: { reference: p.id, rail: railName, said: event.state } });
    if (event.state === 'successful' && (await exclusive(p.id, (cur) => conflicting(cur, railName)))) return { ok: true };
    await check(p.id); // ask the rail itself; the notification only says when to look
    return { ok: true };
  }

  // -------- payments the rails could not settle: two people decide

  /** The first person proposes the outcome; a second person choosing the same one carries it out. */
  const resolve = (id, { outcome, reason, actor }) =>
    exclusive(id, async (p) => {
      if (!p) throw new ClientError(404, 'No such payment.');
      if (p.status !== 'needs_review') throw new ClientError(409, 'This payment is not waiting for a decision.');
      if (!['paid', 'refund'].includes(outcome)) throw invalid('Choose paid or refund.', 'outcome');
      if (String(reason ?? '').trim().length < 10) throw invalid('Say what you checked (at least 10 characters).', 'reason');
      if (p.kind === 'inward' || p.detail.conflict) throw new ClientError(409, 'This one needs a manual entry in core banking: compare the provider statement with the customer account first.', { code: 'MANUAL' });
      const first = p.detail.proposal;
      if (first?.outcome !== outcome || first.by === actor) {
        store.audit('payment_decision_proposed', { actor, clientId: p.clientId, detail: { reference: id, outcome, reason: String(reason).trim().slice(0, 300) } });
        return staffView(store.updatePayment(id, { detail: { ...p.detail, proposal: { outcome, by: actor, reason: String(reason).trim().slice(0, 500), at: now() } } }));
      }
      store.audit('payment_decision_approved', { actor, clientId: p.clientId, detail: { reference: id, outcome, proposedBy: first.by, reason: String(reason).trim().slice(0, 300) } });
      return staffView(outcome === 'paid' ? await settle(p, { message: 'Confirmed by the payments team.' }) : await refund(p, { message: 'Not paid by the other bank; refunded by the payments team.' }));
    });

  return {
    resolve,
    nameEnquiry,
    transfer,
    payBill,
    validateBill,
    billCatalog,
    categories: () => bills.categories(),
    inward,
    checkDue,
    webhook,
    get: (id) => view(store.payment(id)),
    history: (clientId) => store.paymentsOf(clientId, 30).filter((p) => p.kind !== 'inward').map(view),
    banks: async () => [{ code: ownBank.code, name: ownBank.name, own: true }, ...(await router.banks())],
    fees: (kind, amount) => feeFor(kind, Number(amount), fees),
    view,
    staffView
  };
}
