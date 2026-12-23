// The compliance service, as the hub calls it: with this bank's own key, never the master key.
import { ClientError } from './errors.mjs';

export function createComplianceClient({ url, tenant, key, fetchImpl = fetch, timeoutMs = 60_000 }) {
  const base = url.endsWith('/') ? url : `${url}/`;
  async function call(method, path, body) {
    let res;
    try {
      res = await fetchImpl(new URL(path, base), {
        method,
        headers: { Authorization: `Bearer ${key}`, 'X-Xmylo-Tenant': tenant, Accept: 'application/json', ...(body ? { 'Content-Type': 'application/json' } : {}) },
        body: body ? JSON.stringify(body) : undefined,
        signal: AbortSignal.timeout(timeoutMs)
      });
    } catch (error) {
      throw new ClientError(503, 'Our identity and compliance checks are not available right now. Please try again in a few minutes.', { code: 'COMPLIANCE_UNAVAILABLE', extra: { cause: error.message } });
    }
    const data = await res.json().catch(() => ({}));
    if (!res.ok) throw new ClientError(res.status === 400 ? 400 : 503, data?.error ?? 'Our compliance checks could not finish. Please try again shortly.', { code: 'COMPLIANCE_ERROR' });
    return data;
  }
  return {
    lookup: (q) => call('POST', 'internal/identity/lookup', q),
    review: (clientId) => call('POST', `internal/customers/${clientId}/review`, {}),
    standing: (clientId) => call('GET', `internal/customers/${clientId}/standing`),
    assess: (q) => call('POST', 'internal/transfers/assess', q),
    confirm: (id, q = {}) => call('POST', `internal/transfers/${id}/confirm`, q),
    release: (id, q = {}) => call('POST', `internal/transfers/${id}/release`, q),
    verifyAudit: () => call('GET', 'internal/audit/verify'),
    liveness: (q) => call('POST', 'internal/liveness', q),
    /** The staff console's Compliance section: the caller has checked who is asking. Its refusals keep their status and message. */
    async staff(method, path, body) {
      const res = await fetchImpl(new URL(`internal/staff/${path}`, base), {
        method,
        headers: { Authorization: `Bearer ${key}`, 'X-Xmylo-Tenant': tenant, Accept: 'application/json', ...(body ? { 'Content-Type': 'application/json' } : {}) },
        body: body ? JSON.stringify(body) : undefined,
        signal: AbortSignal.timeout(180_000)
      }).catch((error) => {
        throw new ClientError(503, 'The compliance service is not answering. Please try again shortly.', { code: 'COMPLIANCE_UNAVAILABLE', extra: { cause: error.message } });
      });
      const data = await res.json().catch(() => ({}));
      if (!res.ok) throw new ClientError(res.status, data?.error ?? 'This could not be finished.', { code: 'COMPLIANCE_ERROR' });
      return data;
    },
    event: (type, { actor = null, clientId = null, detail = {} } = {}) => call('POST', 'internal/events', { type, actor, clientId, detail })
  };
}
