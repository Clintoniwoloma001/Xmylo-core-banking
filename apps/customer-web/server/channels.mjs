// Internet banking routes served by the integration hub: opening an account online (BVN / NIN first),
// moving up the CBN KYC tiers, transfers to other banks, bills, children's accounts, and joint and corporate
// accounts operated by several signatories. Money only moves after the transfer PIN or a registered
// fingerprint / face approves that exact payment (authorise(), shared with transfers inside the bank).
const MAX_UPLOAD = 9 * 1024 * 1024;
const MAX_PICTURE = 6 * 1024 * 1024;

/**
 * @param {{ route: Function, hub: ReturnType<typeof import('./services.mjs').createHub>, authorise: Function,
 *           parseTransfer: Function, invalid: Function, ClientError: any, store: any, log: Function }} deps
 */
export function registerChannels({ compliance, proofOf, pinCheck, route, hub, authorise, parseTransfer, invalid, ClientError, store, log }) {
  const actor = (session) => session.loginName ?? session.username;
  const need = () => {
    if (!hub) throw new ClientError(503, 'This service is not switched on for this bank yet.');
  };

  const picture = (v) => {
    if (typeof v !== 'string' || !/^data:image\/(jpeg|png);base64,[A-Za-z0-9+/=]+$/.test(v)) throw invalid('Take the selfie again.', 'face');
    return v;
  };

  // ---------------------------------------------------------------- selfie check and the customer's own limits
  route('POST', '/api/liveness', async ({ session, body }) => {
    if (!compliance) throw new ClientError(503, 'The face check is not switched on for this bank yet.');
    const r = await compliance.liveness({ clientId: session.clientId, image: picture(body?.image), amount: Math.max(0, Number(body?.amount) || 0), purpose: 'transfer', actor: actor(session) });
    store.record(session.username, r.passed ? 'selfie_passed' : 'selfie_failed', r.code ?? '');
    if (!r.passed) throw new ClientError(r.code === 'UNAVAILABLE' ? 503 : 422, r.message, { code: `FACE_${r.code}` });
    return { livenessId: r.livenessId, validMinutes: r.validMinutes };
  }, { maxBody: MAX_PICTURE });
  route('GET', '/api/controls', ({ session }) => {
    if (!compliance) throw new ClientError(503, 'Limits are not available right now.');
    return compliance.controls(session.clientId);
  });
  route('POST', '/api/controls', async ({ session, body }) => {
    if (!compliance) throw new ClientError(503, 'Limits are not available right now.');
    await pinCheck(session, typeof body?.pin === 'string' ? body.pin : '');
    const limit = (v) => (v === null ? null : v === undefined ? undefined : Number(String(v).replace(/,/g, '')));
    const r = await compliance.setControls(session.clientId, { instantTransfers: body?.instantTransfers, optOutDays: body?.optOutDays ?? null, perTransfer: limit(body?.perTransfer), daily: limit(body?.daily), actor: actor(session) });
    store.record(session.username, 'limits_changed', JSON.stringify({ instantTransfers: r.instantTransfers, perTransfer: r.perTransfer, daily: r.daily }));
    return r;
  });

  // ---------------------------------------------------------------- open an account (not signed in)
  route('POST', '/api/open/start', ({ body, ip }) => (need(), hub.start({ bvn: body?.bvn ?? null, nin: body?.nin ?? null, ip })), { auth: false });
  route('POST', '/api/open/resend', ({ body }) => (need(), hub.resend({ applicationId: body?.applicationId })), { auth: false });
  route('POST', '/api/open/verify', ({ body }) => (need(), hub.verify({ applicationId: body?.applicationId, code: String(body?.code ?? '') })), { auth: false });
  route('POST', '/api/open/face', ({ body }) => (need(), hub.face({ applicationId: body?.applicationId, image: picture(body?.image) })), { auth: false, maxBody: MAX_PICTURE });
  route('POST', '/api/open/phone', ({ body }) => (need(), hub.changePhone({ applicationId: body?.applicationId, phone: body?.phone ?? null, code: body?.code ?? null })), { auth: false });
  route(
    'POST',
    '/api/open/complete',
    ({ body }) => {
      need();
      const a = body?.address;
      return hub.complete({
        applicationId: body?.applicationId,
        email: body?.email,
        username: typeof body?.username === 'string' ? body.username.trim().toLowerCase() : body?.username,
        password: body?.password,
        consent: body?.consent === true,
        address: a && typeof a === 'object' ? { line: a.line ?? '', city: a.city ?? '', state: a.state ?? '' } : null
      });
    },
    { auth: false }
  );

  // ---------------------------------------------------------------- KYC tier
  route('GET', '/api/kyc', ({ session }) => (need(), hub.kyc(session.clientId)));
  route(
    'POST',
    '/api/kyc',
    async ({ session, body }) => {
      need();
      const file = (f) => (f && typeof f === 'object' ? { type: String(f.type ?? ''), data: String(f.data ?? '') } : null);
      const result = await hub.submitKyc(session.clientId, {
        bvn: body?.bvn || undefined,
        nin: body?.nin || undefined,
        idDocument: body?.idDocument ? { type: body.idDocument.type, number: body.idDocument.number, expiry: body.idDocument.expiry || null, file: file(body.idDocument.file) } : undefined,
        address: body?.address ? { line: body.address.line, city: body.address.city, state: body.address.state } : undefined,
        addressProof: body?.addressProof ? { type: body.addressProof.type, file: file(body.addressProof.file) } : undefined,
        actor: actor(session)
      });
      store.record(session.username, 'kyc_submitted', result.added?.join(', ') ?? '');
      return result;
    },
    { maxBody: MAX_UPLOAD }
  );

  // ---------------------------------------------------------------- other banks and bills
  route('GET', '/api/banks', async () => {
    need();
    const r = await hub.banks();
    return { banks: r.banks, simulated: r.rails.every((x) => x.mode === 'simulator') };
  });
  route('POST', '/api/name-enquiry', ({ body }) => (need(), hub.nameEnquiry({ bankCode: String(body?.bankCode ?? ''), accountNumber: String(body?.accountNumber ?? '') })));
  route('GET', '/api/fees', ({ query }) => (need(), hub.fees(query.get('kind') === 'bill' ? 'bill' : 'transfer', query.get('amount') ?? '0')));
  route('GET', '/api/payments', ({ session }) => (need(), hub.payments(session.clientId)));
  route('GET', '/api/payments/:reference', ({ session, params }) => (need(), hub.payment(session.clientId, params.reference)));
  route('GET', '/api/bills/categories', () => (need(), hub.billCategories()));
  route('GET', '/api/bills/billers', ({ query }) => (need(), hub.billers(query.get('category') ?? '')));
  route('GET', '/api/bills/items', ({ query }) => (need(), hub.billItems(query.get('billerId') ?? '')));
  route('POST', '/api/bills/validate', ({ body }) =>
    (need(), hub.validateBill({ category: body?.category, billerId: body?.billerId, itemId: body?.itemId, customerId: String(body?.customerId ?? '') }))
  );

  /** A transfer to another bank or a bill, approved with the PIN or a biometric first. */
  route('POST', '/api/payments', async ({ session, body }) => {
    need();
    const p = parseTransfer(body);
    if (p.kind !== 'external' && p.kind !== 'bill') throw invalid('Choose what to pay.', 'kind');
    const method = await authorise(session, p, body?.authorisation);
    const common = { requestId: p.requestId, fromAccountId: p.fromAccountId, amount: Number(p.value), actor: actor(session), ...proofOf(session, body) };
    const receipt =
      p.kind === 'external'
        ? await hub.transfer(session.clientId, { ...common, bankCode: p.bankCode, accountNumber: p.accountNumber, narration: p.narration })
        : await hub.payBill(session.clientId, { ...common, category: p.category, billerId: p.billerId, itemId: p.itemId, customerId: p.customerId, phone: p.phone });
    log(`${p.kind} payment user=${session.username} approved=${method} status=${receipt.status}`);
    store.record(session.username, 'transfer_approved', `${method} ${p.kind} ${receipt.reference}`);
    return receipt;
  });

  // ---------------------------------------------------------------- children's accounts
  route('POST', '/api/children/lookup', ({ session, body }) => (need(), hub.minorLookup(session.clientId, { nin: String(body?.nin ?? ''), actor: actor(session) })));
  route('POST', '/api/children', async ({ session, body }) => {
    need();
    const r = await hub.openMinor(session.clientId, { nin: String(body?.nin ?? ''), relationship: body?.relationship, consent: body?.consent === true, actor: actor(session) });
    store.record(session.username, 'minor_account', r.accountNo ?? r.status);
    return r;
  });

  // ---------------------------------------------------------------- joint and corporate accounts
  route('GET', '/api/managed', ({ session }) => (need(), hub.managed(session.clientId)));
  route('POST', '/api/joint', ({ session, body }) =>
    (need(), hub.inviteJoint(session.clientId, { accountNo: String(body?.accountNo ?? ''), lastName: String(body?.lastName ?? ''), rule: body?.rule, actor: actor(session) }))
  );
  route('POST', '/api/joint/:id', ({ session, params, body }) => (need(), hub.answerJoint(session.clientId, params.id, { accept: body?.accept === true, actor: actor(session) })));
  route('POST', '/api/corporate', ({ session, body }) =>
    (need(),
    hub.applyCorporate(session.clientId, {
      company: { name: body?.company?.name, rcNumber: body?.company?.rcNumber, businessLine: body?.company?.businessLine },
      signatories: Array.isArray(body?.signatories) ? body.signatories.slice(0, 5).map((s) => ({ accountNo: String(s?.accountNo ?? ''), lastName: String(s?.lastName ?? '') })) : [],
      rule: body?.rule,
      actor: actor(session)
    }))
  );

  /** A payment from an account the customer operates for someone else (a child, a joint holder, a company). */
  route('POST', '/api/instructions', async ({ session, body }) => {
    need();
    const p = parseTransfer(body);
    if (p.kind !== 'instruction') throw invalid('Choose what to pay.', 'kind');
    const method = await authorise(session, p, body?.authorisation);
    const r = await hub.instruct(session.clientId, {
      accountId: p.fromAccountId, requestId: p.requestId, to: { bankCode: p.bankCode, accountNumber: p.accountNumber }, amount: Number(p.value), narration: p.narration, livenessId: proofOf(session, body).livenessId, actor: actor(session)
    });
    store.record(session.username, 'transfer_approved', `${method} instruction ${r.id}`);
    return r;
  });
  route('POST', '/api/instructions/:id/approve', async ({ session, params, body }) => {
    need();
    const p = parseTransfer({ ...body, kind: 'approve', instructionId: params.id });
    const method = await authorise(session, p, body?.authorisation);
    const r = await hub.approve(session.clientId, params.id, { actor: actor(session), livenessId: proofOf(session, body).livenessId });
    store.record(session.username, 'transfer_approved', `${method} approval ${params.id}`);
    return r;
  });
  route('POST', '/api/instructions/:id/reject', ({ session, params }) => (need(), hub.reject(session.clientId, params.id, { actor: actor(session) })));
}
