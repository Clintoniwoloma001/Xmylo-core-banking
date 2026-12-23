// The bank's internal services, as internet banking calls them, each with this bank's own key:
//  - the integration hub (account opening, KYC, other banks, bills, children's / joint / corporate accounts);
//  - the compliance service (KYC-tier limits on transfers inside the bank).

/** A refusal or failure from an internal service, with the message and field it gave. */
export class ServiceError extends Error {
  constructor(status, message, extra = {}) {
    super(message);
    this.status = status;
    this.extra = extra;
  }
}

export function createServiceClient({ url, tenant, key, name, fetchImpl = fetch, timeoutMs = 90_000 }) {
  const base = url.endsWith('/') ? url : `${url}/`;
  return async function call(method, path, body) {
    let res;
    try {
      res = await fetchImpl(new URL(path.replace(/^\//, ''), base), {
        method,
        headers: { Authorization: `Bearer ${key}`, 'X-Xmylo-Tenant': tenant, Accept: 'application/json', ...(body !== undefined ? { 'Content-Type': 'application/json' } : {}) },
        body: body !== undefined ? JSON.stringify(body) : undefined,
        signal: AbortSignal.timeout(timeoutMs)
      });
    } catch (error) {
      throw new ServiceError(503, `${name} is not available right now. Please try again in a few minutes.`, { cause: error.message });
    }
    const data = await res.json().catch(() => ({}));
    if (res.ok) return data;
    const { error, code, field, ...rest } = data ?? {};
    const extra = Object.fromEntries(Object.entries({ code, field, limits: rest.limits }).filter(([, v]) => v !== undefined && v !== null));
    throw new ServiceError(res.status >= 500 ? 503 : res.status, error ?? 'This could not be finished. Please try again shortly.', extra);
  };
}

export function createHub({ url, tenant, key, fetchImpl }) {
  const call = createServiceClient({ url, tenant, key, name: 'This service', fetchImpl });
  const c = (id) => `internal/customers/${id}`;
  const q = (params) => new URLSearchParams(Object.entries(params).filter(([, v]) => v !== undefined && v !== null && v !== '')).toString();
  return {
    start: (b) => call('POST', 'internal/onboarding/start', b),
    resend: (b) => call('POST', 'internal/onboarding/resend', b),
    verify: (b) => call('POST', 'internal/onboarding/verify', b),
    face: (b) => call('POST', 'internal/onboarding/face', b),
    changePhone: (b) => call('POST', 'internal/onboarding/phone', b),
    creditCheck: (clientId, b) => call('POST', `${c(clientId)}/credit`, b),
    creditAttach: (clientId, b) => call('POST', `${c(clientId)}/credit/attach`, b),
    complete: (b) => call('POST', 'internal/onboarding/complete', b),
    kyc: (clientId) => call('GET', `${c(clientId)}/kyc`),
    submitKyc: (clientId, b) => call('POST', `${c(clientId)}/kyc`, b),
    minorLookup: (clientId, b) => call('POST', `${c(clientId)}/minors/lookup`, b),
    openMinor: (clientId, b) => call('POST', `${c(clientId)}/minors`, b),
    managed: (clientId) => call('GET', `${c(clientId)}/managed`),
    restricted: (clientId) => call('GET', `${c(clientId)}/restricted`),
    inviteJoint: (clientId, b) => call('POST', `${c(clientId)}/joint`, b),
    answerJoint: (clientId, id, b) => call('POST', `${c(clientId)}/joint/${encodeURIComponent(id)}`, b),
    applyCorporate: (clientId, b) => call('POST', `${c(clientId)}/corporate`, b),
    instruct: (clientId, b) => call('POST', `${c(clientId)}/instructions`, b),
    approve: (clientId, id, b) => call('POST', `${c(clientId)}/instructions/${encodeURIComponent(id)}/approve`, b),
    reject: (clientId, id, b) => call('POST', `${c(clientId)}/instructions/${encodeURIComponent(id)}/reject`, b),
    banks: () => call('GET', 'internal/banks'),
    nameEnquiry: (b) => call('POST', 'internal/name-enquiry', b),
    fees: (kind, amount) => call('GET', `internal/fees?${q({ kind, amount })}`),
    transfer: (clientId, b) => call('POST', `${c(clientId)}/transfers`, b),
    payments: (clientId) => call('GET', `${c(clientId)}/payments`),
    payment: (clientId, ref) => call('GET', `${c(clientId)}/payments/${encodeURIComponent(ref)}`),
    billCategories: () => call('GET', 'internal/bills/categories'),
    billers: (category) => call('GET', `internal/bills/billers?${q({ category })}`),
    billItems: (billerId) => call('GET', `internal/bills/items?${q({ billerId })}`),
    validateBill: (b) => call('POST', 'internal/bills/validate', b),
    payBill: (clientId, b) => call('POST', `${c(clientId)}/bills`, b)
  };
}

export function createCompliance({ url, tenant, key, fetchImpl }) {
  const call = createServiceClient({ url, tenant, key, name: 'Our checking service', fetchImpl, timeoutMs: 75_000 });
  return {
    liveness: (b) => call('POST', 'internal/liveness', b),
    controls: (clientId) => call('GET', `internal/customers/${clientId}/controls`),
    setControls: (clientId, b) => call('POST', `internal/customers/${clientId}/controls`, b),
    assess: (b) => call('POST', 'internal/transfers/assess', b),
    confirm: (id, b = {}) => call('POST', `internal/transfers/${encodeURIComponent(id)}/confirm`, b),
    release: (id) => call('POST', `internal/transfers/${encodeURIComponent(id)}/release`, {})
  };
}
