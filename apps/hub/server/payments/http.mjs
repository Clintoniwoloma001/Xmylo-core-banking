// One way to call a payment provider: JSON over HTTPS with a timeout, and a classification of what went
// wrong that the router can act on.
//  - not_sent: the request never reached the provider (refused connection, DNS). Safe to try another rail.
//  - unknown:  it may have reached them (timeout, 5xx). The money may have moved: query, never resend.
//  - refused:  the provider answered with an error. Its message is kept.
export class RailError extends Error {
  /** @param {string} message @param {{ kind: 'not_sent' | 'unknown' | 'refused', status?: number, body?: any }} detail */
  constructor(message, { kind, status = null, body = null }) {
    super(message);
    this.name = 'RailError';
    this.kind = kind;
    this.status = status;
    this.body = body;
  }
}

const NOT_SENT = new Set(['ECONNREFUSED', 'ENOTFOUND', 'EAI_AGAIN', 'EHOSTUNREACH', 'ENETUNREACH', 'CERT_HAS_EXPIRED', 'DEPTH_ZERO_SELF_SIGNED_CERT']);

/**
 * @param {typeof fetch} fetchImpl
 * @param {string} provider name for messages
 */
export function jsonClient(fetchImpl, provider, timeoutMs = 30_000) {
  return async function call(url, { method = 'GET', headers = {}, body, form, okStatuses = [] } = {}) {
    let res;
    let text = '';
    try {
      res = await fetchImpl(url, {
        method,
        headers: { Accept: 'application/json', ...(body !== undefined ? { 'Content-Type': 'application/json' } : {}), ...(form ? { 'Content-Type': 'application/x-www-form-urlencoded' } : {}), ...headers },
        body: body !== undefined ? JSON.stringify(body) : form ? new URLSearchParams(form) : undefined,
        signal: AbortSignal.timeout(timeoutMs)
      });
      text = await res.text();
    } catch (error) {
      const code = error?.cause?.code ?? error?.code;
      if (error?.name === 'TimeoutError') throw new RailError(`${provider} did not answer in time.`, { kind: 'unknown' });
      throw new RailError(`${provider} could not be reached (${code ?? error?.message}).`, { kind: NOT_SENT.has(code) ? 'not_sent' : 'unknown' });
    }
    let data = null;
    try {
      data = text ? JSON.parse(text) : null;
    } catch {
      data = { raw: text.slice(0, 200) };
    }
    if (res.ok || okStatuses.includes(res.status)) return { status: res.status, data };
    const message = data?.message ?? data?.error ?? data?.errors?.[0]?.message ?? data?.ResponseDescription ?? `HTTP ${res.status}`;
    throw new RailError(`${provider}: ${String(message).slice(0, 200)}`, { kind: res.status >= 500 || res.status === 429 ? 'unknown' : 'refused', status: res.status, body: data });
  };
}
