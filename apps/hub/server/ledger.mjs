// The hub's Fineract postings: debits for transfers and bills, fees as savings charges, reversals, credits
// for incoming transfers, and transfers between accounts the hub operates under a mandate.
// Each posting carries the payment reference as its receipt number, so it can be traced both ways.
import { CoreError } from '../../compliance/server/core.mjs';

const FMT = { locale: 'en', dateFormat: 'yyyy-MM-dd' };
export const lagosToday = (t = Date.now()) => new Date(t + 3_600_000).toISOString().slice(0, 10);

/**
 * @param {{ core: ReturnType<typeof import('../../compliance/server/core.mjs').createCore>, names: { outward: string, inward: string, bills: string, fee: string }, now?: () => number }} deps
 */
export function createLedger({ core, names, now = () => Date.now() }) {
  let ids = null;
  /** Payment type and charge IDs, looked up by name once (the seed creates them). */
  async function lookup() {
    if (ids) return ids;
    const [types, charges] = await Promise.all([core.get('paymenttypes'), core.get('charges')]);
    const type = (name) => {
      const t = (types ?? []).find((x) => x.name === name);
      if (!t) throw new Error(`Payment type "${name}" is missing in Fineract. Run ./scripts/xmylo.sh seed.`);
      return t.id;
    };
    const fee = (charges ?? []).find((c) => c.name === names.fee);
    if (!fee) throw new Error(`Charge "${names.fee}" is missing in Fineract. Run ./scripts/xmylo.sh seed.`);
    ids = { outward: type(names.outward), inward: type(names.inward), bills: type(names.bills), feeCharge: fee.id };
    return ids;
  }

  return {
    lookup,
    /** The account as the hub needs it: owner, number, status and money available. */
    async account(accountId) {
      const a = await core.get(`savingsaccounts/${accountId}`);
      const balance = Number(a?.summary?.accountBalance ?? 0);
      const held = Number(a?.summary?.totalOnHoldFunds ?? a?.onHoldFunds ?? 0) + Number(a?.savingsAmountOnHold ?? 0);
      return {
        id: a.id,
        accountNo: a.accountNo,
        clientId: a.clientId ?? null,
        clientName: a.clientName ?? a.groupName ?? '',
        officeId: a.officeId ?? null,
        product: a.savingsProductName,
        active: !!a.status?.active,
        debitBlocked: !!(a.subStatus?.blockDebit || a.subStatus?.block),
        balance,
        available: Number(a?.summary?.availableBalance ?? balance - held),
        currency: a.currency?.code ?? 'NGN'
      };
    },
    /** Finds one of the bank's own accounts by its number (for transfers within the bank). */
    async findAccount(accountNo) {
      const hits = await core.get(`search?query=${encodeURIComponent(accountNo)}&resource=savings&exactMatch=true`);
      const hit = (hits ?? []).find((h) => h.entityType === 'SAVING' && h.entityAccountNo === accountNo);
      return hit ? { id: hit.entityId, accountNo: hit.entityAccountNo, clientId: hit.parentId ?? null, clientName: hit.parentName ?? '' } : null;
    },
    async debit(accountId, { amount, kind, reference, note }) {
      const { outward, bills } = await lookup();
      const r = await core.post(`savingsaccounts/${accountId}/transactions?command=withdrawal`, {
        ...FMT, transactionDate: lagosToday(now()), transactionAmount: amount, paymentTypeId: kind === 'bill' ? bills : outward, receiptNumber: reference, note: note.slice(0, 1000)
      });
      return r.resourceId;
    },
    async credit(accountId, { amount, reference, note }) {
      const { inward } = await lookup();
      const r = await core.post(`savingsaccounts/${accountId}/transactions?command=deposit`, {
        ...FMT, transactionDate: lagosToday(now()), transactionAmount: amount, paymentTypeId: inward, receiptNumber: reference, note: note.slice(0, 1000)
      });
      return r.resourceId;
    },
    /** The debit made for a payment reference, when Fineract's answer to it was lost. */
    async findDebit(accountId, reference) {
      const a = await core.get(`savingsaccounts/${accountId}?associations=transactions`);
      const hit = (a?.transactions ?? []).find((t) => t.transactionType?.withdrawal && !t.reversed && t.paymentDetailData?.receiptNumber === reference);
      return hit?.id ?? null;
    },
    /** Reverses a posting; Fineract keeps both the original and the reversal. */
    async reverse(accountId, transactionId) {
      // Already reversed (the hub stopped just after asking): nothing more to do, and never twice.
      const existing = await core.get(`savingsaccounts/${accountId}/transactions/${transactionId}`);
      if (existing?.reversed) return;
      try {
        await core.post(`savingsaccounts/${accountId}/transactions/${transactionId}?command=reverse`, {});
      } catch (error) {
        if (!(error instanceof CoreError) || ![400, 403, 404].includes(error.status)) throw error;
        await core.post(`savingsaccounts/${accountId}/transactions/${transactionId}?command=undo`, { ...FMT, transactionDate: lagosToday(now()), transactionAmount: 0 });
      }
    },
    /** Adds the fee to the account as a charge due today (not yet paid). */
    async addFee(accountId, amount) {
      const { feeCharge } = await lookup();
      const r = await core.post(`savingsaccounts/${accountId}/charges`, { ...FMT, chargeId: feeCharge, amount, dueDate: lagosToday(now()) });
      return r.resourceId;
    },
    async payFee(accountId, chargeId, amount) {
      await core.post(`savingsaccounts/${accountId}/charges/${chargeId}?command=paycharge`, { ...FMT, amount, dueDate: lagosToday(now()) });
    },
    async dropFee(accountId, chargeId) {
      try {
        await core.delete(`savingsaccounts/${accountId}/charges/${chargeId}`);
      } catch (error) {
        if (!(error instanceof CoreError)) throw error;
        await core.post(`savingsaccounts/${accountId}/charges/${chargeId}?command=waive`, {});
      }
    },
    /** A transfer between two accounts in the bank, made by the hub (accounts operated under a mandate). */
    async transferWithin({ from, to, amount, description, reference }) {
      const r = await core.post('accounttransfers', {
        ...FMT, fromOfficeId: from.officeId, fromClientId: from.clientId, fromAccountType: 2, fromAccountId: from.id,
        toOfficeId: to.officeId, toClientId: to.clientId, toAccountType: 2, toAccountId: to.id,
        transferDate: lagosToday(now()), transferAmount: amount, transferDescription: `${description} (${reference})`.slice(0, 200)
      });
      return r.resourceId;
    }
  };
}
