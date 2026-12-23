// Accounts operated by more than one person, or by someone other than the owner:
//  - a child's account: the parent or guardian operates it (any payment needs only them);
//  - a joint account: two customers; the operating rule is "either to sign" or "both to sign";
//  - a corporate account: the company's signatories; the rule says how many must approve ("any 2").
// A payment out of such an account is an instruction: the signatory who starts it approves it with their
// PIN or fingerprint, the others see it in internet banking and approve or reject it, and the hub makes the
// payment as soon as the rule is met. Instructions expire after 72 hours.
// The mandate is also written on the account in Fineract (xmylo_account_mandate) so staff can see it.
import { randomUUID } from 'node:crypto';
import { CoreError } from '../../compliance/server/core.mjs';
import { ClientError, invalid } from './errors.mjs';
import { HUB_TABLES } from './schema.mjs';
import { lagosToday } from './ledger.mjs';

const FMT = { locale: 'en', dateFormat: 'yyyy-MM-dd' };
const DT = { ...FMT, dateTimeFormat: 'yyyy-MM-dd HH:mm:ss' };
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;
const TTL_MS = 72 * 3_600_000;
const lagosNow = (t) => new Date(t + 3_600_000).toISOString().slice(0, 19).replace('T', ' ');

export function ruleText(rule, count) {
  if (rule.type === 'any') return count > 1 ? 'Either to sign' : 'Sole signatory';
  if (rule.type === 'all') return count === 2 ? 'Both to sign' : 'All to sign';
  return `Any ${rule.count} of ${count} to sign`;
}

/** How many more approvals an instruction needs under a rule. */
export function approvalsNeeded(rule, approvals, signatories) {
  const n = new Set(approvals.map((a) => a.clientId)).size;
  const need = rule.type === 'any' ? 1 : rule.type === 'all' ? signatories.length : Math.min(rule.count, signatories.length);
  return Math.max(0, need - n);
}

/**
 * @param {{ core: object, ledger: object, payments: object, compliance: object, notify: object, store: object, onboarding: object,
 *           settings: { bankName: string, ownBankCode: string }, log?: (l: string) => void, now?: () => number }} deps
 */
export function createMandates({ core, ledger, payments, compliance, notify, store, onboarding, settings, log = () => {}, now = () => Date.now() }) {
  async function writeOnAccount(accountId, values) {
    const body = { ...values, set_at: lagosNow(now()), ...DT };
    try {
      await core.post(`datatables/${HUB_TABLES.mandate.name}/${accountId}`, body);
    } catch (error) {
      if (!(error instanceof CoreError)) throw error;
      await core.put(`datatables/${HUB_TABLES.mandate.name}/${accountId}`, body);
    }
  }

  async function register({ accountId, kind, ownerId, signatories, rule, label, until = null }) {
    store.saveMandate({ accountId, kind, ownerId, data: { rule, label, until, names: Object.fromEntries(signatories.map((s) => [s.clientId, s.name])) }, signatories });
    await writeOnAccount(accountId, {
      mandate_type: { minor: "Child's account (guardian operates)", joint: 'Joint account', corporate: 'Corporate account' }[kind],
      operating_rule: ruleText(rule, signatories.length),
      signatories: signatories.map((s) => `${s.name} (${s.role}, customer ${s.clientId})`).join('; ').slice(0, 500),
      valid_until: until
    }).catch((error) => log(`mandate on account ${accountId} not written to Fineract: ${error.message}`));
  }

  async function accountView(m, clientId) {
    const a = await ledger.account(m.accountId).catch(() => null);
    const signatories = store.signatoriesOf(m.accountId);
    const pending = store.instructionsFor([m.accountId], 20).filter((i) => i.status === 'pending');
    return {
      accountId: m.accountId,
      accountNo: a?.accountNo ?? null,
      name: m.label,
      product: a?.product ?? null,
      balance: a?.balance ?? null,
      available: a?.available ?? null,
      currency: a?.currency ?? 'NGN',
      active: a?.active ?? false,
      kind: m.kind,
      myRole: m.myRole,
      rule: ruleText(m.rule, signatories.length),
      signatories: signatories.map((s) => ({ name: m.names?.[s.clientId] ?? `Customer ${s.clientId}`, role: s.role, me: s.clientId === clientId })),
      until: m.until ?? null,
      waitingForMe: pending.filter((i) => !i.approvals.some((x) => x.clientId === clientId)).length,
      pending: pending.length
    };
  }

  async function managed(clientId) {
    const list = store.mandatesFor(clientId);
    const accounts = [];
    for (const m of list) accounts.push(await accountView(m, clientId));
    const ids = list.map((m) => m.accountId);
    const instructions = store.instructionsFor(ids, 30).map((i) => instructionView(i, clientId));
    const invitations = store.invitationsFor(clientId).map((v) => ({
      id: v.id, kind: v.kind, status: v.status, incoming: v.toId === clientId, from: v.fromName, to: v.toName, rule: v.ruleText, createdAt: new Date(v.createdAt).toISOString(), expiresAt: new Date(v.expiresAt).toISOString()
    }));
    return { accounts, instructions, invitations };
  }

  /** Account IDs the customer owns that are under a joint mandate: ordinary transfers from them are not allowed. */
  const restrictedOwnAccounts = (clientId) => store.mandatesOwnedBy(clientId).filter((m) => m.kind === 'joint').map((m) => m.accountId);

  function instructionView(i, clientId) {
    const m = store.mandate(i.accountId);
    const signatories = store.signatoriesOf(i.accountId);
    return {
      id: i.id,
      accountId: i.accountId,
      accountName: m?.label ?? null,
      status: i.status,
      amount: i.amount,
      to: i.to,
      narration: i.narration,
      createdBy: m?.names?.[i.createdBy] ?? `Customer ${i.createdBy}`,
      createdAt: new Date(i.createdAt).toISOString(),
      expiresAt: new Date(i.expiresAt).toISOString(),
      approvals: i.approvals.map((a) => ({ name: m?.names?.[a.clientId] ?? `Customer ${a.clientId}`, at: new Date(a.at).toISOString(), me: a.clientId === clientId })),
      needed: approvalsNeeded(m?.rule ?? { type: 'all' }, i.approvals, signatories),
      canApprove: i.status === 'pending' && signatories.some((s) => s.clientId === clientId) && !i.approvals.some((a) => a.clientId === clientId),
      result: i.result ?? null
    };
  }

  function signatoryOf(accountId, clientId) {
    const m = store.mandate(accountId);
    if (!m || !store.signatoriesOf(accountId).some((s) => s.clientId === clientId)) throw new ClientError(403, "You can't operate this account.", { code: 'NOT_A_SIGNATORY' });
    return m;
  }

  /** Large payments need a selfie from whoever gives the last approval. Asked before anything is recorded. */
  async function needFace(m, amount, livenessId) {
    if (livenessId) return;
    const s = await compliance.standing(m.ownerId);
    if (s.liveness && (amount >= s.liveness.perTransfer || (s.usedToday ?? 0) + amount >= s.liveness.dailyTotal)) {
      throw new ClientError(422, 'For a payment this large we need a quick selfie to confirm it is you.', { code: 'LIVENESS_REQUIRED' });
    }
  }

  async function execute(i, face = {}) {
    const claimed = store.updateInstruction(i.id, 'pending', { status: 'executing' });
    if (!claimed) return store.instruction(i.id);
    const m = store.mandate(i.accountId);
    let result;
    try {
      if (i.to.bankCode && i.to.bankCode !== settings.ownBankCode) {
        const receipt = await payments.transfer({
          requestKey: `instruction:${i.id}`, clientId: m.ownerId, accountId: i.accountId, mandate: m, limitsClientId: m.ownerId, instructionId: i.id, ...face,
          bankCode: i.to.bankCode, accountNumber: i.to.accountNumber, amount: i.amount, narration: i.narration, actor: i.approvals.map((a) => a.actor).join(', ')
        });
        result = { ok: ['successful', 'pending'].includes(receipt.status), reference: receipt.reference, status: receipt.status, statusText: receipt.statusText, message: receipt.message };
      } else {
        const from = await ledger.account(i.accountId);
        const target = await ledger.findAccount(i.to.accountNumber);
        if (!target) throw new ClientError(404, 'The receiving account no longer exists.');
        const verdict = await compliance.assess({ clientId: m.ownerId, kind: target.clientId === m.ownerId ? 'own' : 'beneficiary', amount: i.amount, toClientId: target.clientId, toAccountId: target.id, actor: 'mandate', ...face });
        if (verdict.decision !== 'allow') throw new ClientError(422, verdict.message, { code: verdict.code });
        const [fromClient, toClient] = await Promise.all([core.get(`clients/${from.clientId}`), core.get(`clients/${target.clientId}`)]);
        const id = await ledger.transferWithin({
          from: { ...from, officeId: fromClient.officeId }, to: { ...target, officeId: toClient.officeId }, amount: i.amount, description: i.narration || `Payment from ${m.label}`, reference: i.id.slice(0, 8)
        });
        if (verdict.assessmentId) await compliance.confirm(verdict.assessmentId, { reference: String(id) }).catch(() => {});
        result = { ok: true, reference: String(id).padStart(6, '0'), status: 'successful', statusText: 'Successful' };
      }
    } catch (error) {
      result = { ok: false, status: 'failed', statusText: 'Not sent', message: error instanceof ClientError ? error.message : 'The payment could not be made. No money left the account.' };
      if (!(error instanceof ClientError)) log(`instruction ${i.id}: ${error.message}`);
    }
    const done = store.updateInstruction(i.id, 'executing', { status: result.ok ? 'executed' : 'failed', data: { ...dataOf(i), result } });
    store.audit(result.ok ? 'instruction_executed' : 'instruction_failed', { clientId: m.ownerId, detail: { instruction: i.id, reference: result.reference ?? null } });
    return done;
  }
  const dataOf = (i) => ({ amount: i.amount, to: i.to, narration: i.narration, approvals: i.approvals, result: i.result ?? null });

  async function notifyOthers(i, actorClientId, text) {
    const m = store.mandate(i.accountId);
    for (const s of store.signatoriesOf(i.accountId)) {
      if (s.clientId === actorClientId) continue;
      const c = await core.get(`clients/${s.clientId}`).catch(() => null);
      if (c?.emailAddress) await notify.email(c.emailAddress, `${m.label}: approval needed`, `${text}\n\nSign in to internet banking and open "Accounts you manage" to approve or reject it.\n\n${settings.bankName}`).catch(() => {});
    }
  }

  /** A signatory starts a payment. Their own approval (PIN or biometric, checked by internet banking) is the first. */
  async function instruct({ clientId, accountId, requestId, to, amount, narration, actor, livenessId = null }) {
    if (!UUID.test(String(requestId ?? ''))) throw invalid('This payment is missing its reference. Reload the page and try again.');
    const m = signatoryOf(accountId, clientId);
    const value = Math.round(Number(amount) * 100) / 100;
    if (!(value >= 1 && value <= 1e9)) throw invalid('Enter an amount of at least ₦1.', 'amount');
    const payee = await payments.nameEnquiry({ bankCode: String(to?.bankCode ?? ''), accountNumber: String(to?.accountNumber ?? '') });
    const account = await ledger.account(accountId);
    if (account.available < value) throw new ClientError(422, 'Not enough money in this account.', { code: 'INSUFFICIENT_FUNDS', field: 'amount' });
    const alone = approvalsNeeded(m.rule, [{ clientId }], store.signatoriesOf(accountId)) === 0;
    if (alone) await needFace(m, value, livenessId);
    const { instruction, created } = store.createInstruction({
      id: randomUUID(), accountId, createdBy: clientId, requestKey: `instruct:${clientId}:${requestId.toLowerCase()}`, status: 'pending', ttlMs: TTL_MS,
      data: { amount: value, to: { bankCode: payee.bankCode, bankName: payee.bankName, accountNumber: payee.accountNumber, accountName: payee.accountName }, narration: String(narration ?? '').trim().slice(0, 100), approvals: [{ clientId, at: now(), actor }] }
    });
    if (!created) return instructionView(instruction, clientId);
    store.audit('instruction_created', { actor, clientId: m.ownerId, detail: { instruction: instruction.id, amount: value } });
    if (approvalsNeeded(m.rule, instruction.approvals, store.signatoriesOf(accountId)) === 0) return instructionView(await execute(instruction, { livenessId, livenessClientId: clientId }), clientId);
    await notifyOthers(instruction, clientId, `${m.names?.[clientId] ?? 'A signatory'} wants to pay ₦${value.toLocaleString('en-NG')} to ${payee.accountName} (${payee.bankName}) from ${m.label}.`);
    return instructionView(store.instruction(instruction.id), clientId);
  }

  async function approve({ clientId, instructionId, actor, livenessId = null }) {
    const i = store.instruction(String(instructionId));
    if (!i) throw new ClientError(404, 'No such payment.', { code: 'NOT_FOUND' });
    const m = signatoryOf(i.accountId, clientId);
    if (i.status !== 'pending') throw new ClientError(409, i.status === 'expired' ? 'This payment expired before everyone approved it.' : 'This payment has already been decided.', { code: 'NOT_PENDING' });
    if (now() > i.expiresAt) throw new ClientError(409, 'This payment expired before everyone approved it.', { code: 'EXPIRED' });
    if (i.approvals.some((a) => a.clientId === clientId)) throw new ClientError(409, 'You have already approved this payment.', { code: 'ALREADY_APPROVED' });
    const approvals = [...i.approvals, { clientId, at: now(), actor }];
    if (approvalsNeeded(m.rule, approvals, store.signatoriesOf(i.accountId)) === 0) await needFace(m, i.amount, livenessId);
    const updated = store.updateInstruction(i.id, 'pending', { status: 'pending', data: { ...dataOf(i), approvals } });
    if (!updated) throw new ClientError(409, 'This payment has already been decided.', { code: 'NOT_PENDING' });
    store.audit('instruction_approved', { actor, clientId: m.ownerId, detail: { instruction: i.id } });
    if (approvalsNeeded(m.rule, approvals, store.signatoriesOf(i.accountId)) === 0) return instructionView(await execute(updated, { livenessId, livenessClientId: clientId }), clientId);
    return instructionView(updated, clientId);
  }

  async function reject({ clientId, instructionId, actor }) {
    const i = store.instruction(String(instructionId));
    if (!i) throw new ClientError(404, 'No such payment.', { code: 'NOT_FOUND' });
    const m = signatoryOf(i.accountId, clientId);
    const updated = store.updateInstruction(i.id, 'pending', { status: 'rejected', data: { ...dataOf(i), result: { ok: false, message: `Rejected by ${m.names?.[clientId] ?? 'a signatory'}` } } });
    if (!updated) throw new ClientError(409, 'This payment has already been decided.', { code: 'NOT_PENDING' });
    store.audit('instruction_rejected', { actor, clientId: m.ownerId, detail: { instruction: i.id } });
    await notifyOthers(i, clientId, `${m.names?.[clientId] ?? 'A signatory'} rejected the payment of ₦${i.amount.toLocaleString('en-NG')} to ${i.to.accountName}.`);
    return instructionView(updated, clientId);
  }

  // ------------------------------------------------------------ joint accounts

  /** Finds a customer by their account number; the surname must match so account numbers can't be fished. */
  async function customerByAccount(accountNo, lastName) {
    if (!/^\d{6,12}$/.test(String(accountNo ?? ''))) throw invalid('Enter their account number.', 'accountNo');
    const a = await ledger.findAccount(String(accountNo));
    const c = a?.clientId ? await core.get(`clients/${a.clientId}`) : null;
    const surname = String(lastName ?? '').trim().toLowerCase();
    if (!c || !surname || !String(c.lastname ?? c.displayName ?? '').toLowerCase().split(/\s+/).includes(surname)) {
      throw new ClientError(404, "We couldn't match that account number and surname to a customer.", { code: 'NO_MATCH', field: 'accountNo' });
    }
    return c;
  }

  async function inviteJoint({ clientId, accountNo, lastName, rule, actor }) {
    if (!['either', 'both'].includes(rule)) throw invalid('Choose how the account is operated.', 'rule');
    const [me, other] = await Promise.all([core.get(`clients/${clientId}`), customerByAccount(accountNo, lastName)]);
    if (other.id === clientId) throw invalid("Choose someone else: you're already on the account.", 'accountNo');
    for (const [c, who] of [[me, 'Your'], [other, 'Their']]) {
      const s = await compliance.standing(c.id);
      if (!c.active || s.tier === 'Unverified' || s.status === 'restricted') throw new ClientError(403, `${who} account must be active and verified (Tier 1 or above) to open a joint account.`, { code: 'NOT_VERIFIED' });
    }
    const id = store.createInvitation({
      kind: 'joint', fromId: clientId, toId: other.id, ttlMs: 7 * 86_400_000,
      data: { rule, ruleText: rule === 'either' ? 'Either to sign' : 'Both to sign', fromName: me.displayName, toName: other.displayName, actor }
    });
    if (other.emailAddress) {
      await notify.email(other.emailAddress, 'Joint account invitation', `${me.displayName} has invited you to open a joint account with ${settings.bankName} (${rule === 'either' ? 'either of you can approve payments' : 'both of you must approve each payment'}).\n\nSign in to internet banking and open "Accounts you manage" to accept or decline. The invitation expires in 7 days.\n\n${settings.bankName}`).catch(() => {});
    }
    store.audit('joint_invited', { actor, clientId, detail: { invitation: id, to: other.id } });
    return { id, to: other.displayName, status: 'pending' };
  }

  async function answerJoint({ clientId, invitationId, accept, actor }) {
    const v = store.invitation(String(invitationId));
    if (!v || v.toId !== clientId) throw new ClientError(404, 'No such invitation.', { code: 'NOT_FOUND' });
    if (v.status !== 'pending' || now() > v.expiresAt) throw new ClientError(409, 'This invitation is no longer open.', { code: 'NOT_PENDING' });
    if (!accept) {
      store.setInvitation(v.id, 'pending', 'declined');
      return { status: 'declined' };
    }
    const claimed = store.setInvitation(v.id, 'pending', 'opening');
    if (!claimed) throw new ClientError(409, 'This invitation is no longer open.', { code: 'NOT_PENDING' });
    try {
      const r = await onboarding.lookup();
      const account = await onboarding.openSavings(v.fromId, r.products.current, `XMY-J-${v.id.slice(0, 8).toUpperCase()}`);
      const label = `${v.fromName} & ${v.toName}`;
      await register({ accountId: account.id, kind: 'joint', ownerId: v.fromId, rule: { type: v.rule === 'either' ? 'any' : 'all' }, label, signatories: [{ clientId: v.fromId, role: 'holder', name: v.fromName }, { clientId: v.toId, role: 'holder', name: v.toName }] });
      store.setInvitation(v.id, 'opening', 'accepted', { ...v, accountNo: account.accountNo });
      store.audit('joint_opened', { actor, clientId: v.fromId, detail: { account: account.accountNo, with: v.toId } });
      return { status: 'accepted', accountNo: account.accountNo, name: label };
    } catch (error) {
      store.setInvitation(v.id, 'opening', 'pending');
      throw error;
    }
  }

  // ------------------------------------------------------------ corporate accounts

  async function applyCorporate({ clientId, company, signatories, rule, actor }) {
    const name = String(company?.name ?? '').trim();
    const rc = String(company?.rcNumber ?? '').trim().toUpperCase();
    if (name.length < 3 || name.length > 100) throw invalid("Enter the company's registered name.", 'companyName');
    if (!/^(RC|BN|IT)?\d{4,8}$/.test(rc.replace(/\s+/g, ''))) throw invalid('Enter the CAC registration number (RC, BN or IT number).', 'rcNumber');
    const me = await core.get(`clients/${clientId}`);
    const people = [me];
    for (const s of Array.isArray(signatories) ? signatories.slice(0, 5) : []) {
      const c = await customerByAccount(s.accountNo, s.lastName);
      if (!people.some((p) => p.id === c.id)) people.push(c);
    }
    for (const p of people) {
      const s = await compliance.standing(p.id);
      if (!p.active || s.tier === 'Unverified') throw new ClientError(403, `${p.displayName} must have a verified account (BVN checked) to be a signatory.`, { code: 'SIGNATORY_NOT_VERIFIED' });
    }
    const required = rule?.type === 'count' ? Number(rule.count) : rule?.type === 'all' ? people.length : 1;
    if (!(required >= 1 && required <= people.length)) throw invalid(`Choose between 1 and ${people.length} signatories to approve each payment.`, 'rule');
    const r = await onboarding.lookup();
    const made = await core.post('clients', {
      ...FMT, officeId: r.officeId, legalFormId: 2, fullname: name, externalId: `XMY-B-${String(Date.now()).slice(-8)}`, active: false, submittedOnDate: lagosToday(now()),
      clientNonPersonDetails: { incorpNumber: rc, remarks: String(company?.businessLine ?? '').slice(0, 100) || undefined }
    });
    const companyId = made.clientId ?? made.resourceId;
    const theRule = required === 1 ? { type: 'any' } : required === people.length ? { type: 'all' } : { type: 'count', count: required };
    await core.post(`clients/${companyId}/notes`, {
      note: `Corporate account applied for online by ${me.displayName}. Signatories: ${people.map((p) => `${p.displayName} (customer ${p.id})`).join(', ')}. Rule: ${ruleText(theRule, people.length)}. Before activating: check the CAC certificate, status report and board resolution, then record a decision on the xmylo_compliance_review tab.`
    }).catch(() => {});
    const app = store.createApplication({ kind: 'corporate', status: 'review', data: { applicant: clientId, name, rc, rule: theRule, signatories: people.map((p) => ({ clientId: p.id, name: p.displayName })), steps: { clientId: companyId } } });
    store.updateApplication(app, { clientId: companyId });
    store.audit('corporate_applied', { actor, clientId: companyId, detail: { application: app, applicant: clientId } });
    await compliance.review(companyId).catch(() => {});
    return { status: 'review', message: `We've received the application for ${name}. Please bring or email the CAC documents and board resolution to your branch; we'll open the account once they're checked.` };
  }

  /** Opens corporate accounts the bank has activated after checking the company's documents. */
  async function resumeCorporate() {
    let opened = 0;
    for (const app of store.applicationsWaiting(['review'])) {
      if (app.kind !== 'corporate') continue;
      try {
        const c = await core.get(`clients/${app.data.steps.clientId}`);
        if (!c.active) continue;
        const r = await onboarding.lookup();
        const account = await onboarding.openSavings(c.id, r.products.current, `XMY-BS-${app.id.slice(0, 8).toUpperCase()}`);
        await register({ accountId: account.id, kind: 'corporate', ownerId: c.id, rule: app.data.rule, label: app.data.name, signatories: app.data.signatories.map((s) => ({ ...s, role: 'signatory' })) });
        store.updateApplication(app.id, { status: 'open', data: { ...app.data, steps: { ...app.data.steps, account } } });
        for (const s of app.data.signatories) {
          const p = await core.get(`clients/${s.clientId}`).catch(() => null);
          if (p?.emailAddress) await notify.email(p.emailAddress, `${app.data.name}: account open`, `The corporate account for ${app.data.name} is open (account number ${account.accountNo}). You're a signatory; you'll find it under "Accounts you manage".\n\n${settings.bankName}`).catch(() => {});
        }
        opened++;
      } catch (error) {
        log(`corporate application ${app.id}: ${error.message}`);
      }
    }
    return opened;
  }

  return { register, managed, instruct, approve, reject, inviteJoint, answerJoint, applyCorporate, resumeCorporate, restrictedOwnAccounts, expire: () => store.expireInstructions() };
}
