// Fineract (the core) as the compliance service's own login: a Keycloak client-credentials token for the
// xmylo-compliance client, which Fineract maps to the Fineract user "xmylo-compliance" and its narrow role.
import http from 'node:http';
import https from 'node:https';
import { randomBytes } from 'node:crypto';

export class CoreError extends Error {
  constructor(status, body, path) {
    const detail = body?.errors?.map((e) => e.defaultUserMessage ?? e.developerMessage).join('; ') || body?.defaultUserMessage || '';
    super(`Fineract answered ${status} for ${path}${detail ? `: ${detail}` : ''}`);
    this.status = status;
    this.body = body;
  }
}

export class CoreUnavailable extends Error {}

/** Fetches a client-credentials token and keeps it until shortly before it expires. */
export function clientCredentials({ tokenUrl, clientId, clientSecret, fetchImpl = fetch }) {
  let held = { token: null, until: 0 };
  let pending = null;
  return async () => {
    if (Date.now() < held.until) return held.token;
    pending ??= (async () => {
      const res = await fetchImpl(tokenUrl, {
        method: 'POST',
        body: new URLSearchParams({ grant_type: 'client_credentials', client_id: clientId, client_secret: clientSecret }),
        signal: AbortSignal.timeout(10_000)
      }).catch((error) => {
        throw new CoreUnavailable(`Keycloak did not answer: ${error.message}`);
      });
      const body = await res.json().catch(() => ({}));
      if (!res.ok) throw new CoreUnavailable(`Keycloak refused the ${clientId} login (${body.error_description ?? body.error ?? res.status})`);
      held = { token: body.access_token, until: Date.now() + Math.max(10, body.expires_in - 30) * 1000 };
      return held.token;
    })().finally(() => {
      pending = null;
    });
    return pending;
  };
}

/** @param {{ baseUrl: string, tenant: string, allowSelfSigned: boolean, token: () => Promise<string>, timeoutMs?: number }} options */
export function createCore({ baseUrl, tenant, allowSelfSigned, token, timeoutMs = 30_000, keepAlive = true }) {
  const base = new URL('fineract-provider/api/v1/', baseUrl.endsWith('/') ? baseUrl : `${baseUrl}/`);
  const transport = base.protocol === 'https:' ? https : http;
  const agent = base.protocol === 'https:' ? new https.Agent({ keepAlive, rejectUnauthorized: !allowSelfSigned }) : new http.Agent({ keepAlive });

  async function request(method, path, body, raw = null) {
    const accessToken = await token();
    const payload = raw ? raw.data : body === undefined ? undefined : Buffer.from(JSON.stringify(body));
    const headers = { Accept: 'application/json', 'Fineract-Platform-TenantId': tenant, Authorization: `Bearer ${accessToken}` };
    if (payload) Object.assign(headers, { 'Content-Type': raw ? raw.type : 'application/json', 'Content-Length': String(payload.length) });
    return new Promise((resolve, reject) => {
      const req = transport.request(new URL(path, base), { method, headers, agent, timeout: timeoutMs }, (res) => {
        const chunks = [];
        res.on('data', (c) => chunks.push(c));
        res.on('end', () => {
          const text = Buffer.concat(chunks).toString('utf8');
          let data = null;
          try {
            data = text ? JSON.parse(text) : null;
          } catch {
            data = null;
          }
          if (res.statusCode >= 200 && res.statusCode < 300) resolve(data);
          else reject(new CoreError(res.statusCode, data, `${method} ${path.split('?')[0]}`));
        });
      });
      req.on('timeout', () => req.destroy(new Error('timed out')));
      req.on('error', (error) => reject(new CoreUnavailable(`Fineract did not answer: ${error.message}`)));
      if (payload) req.write(payload);
      req.end();
    });
  }

  return {
    get: (path) => request('GET', path),
    post: (path, body = {}) => request('POST', path, body),
    put: (path, body) => request('PUT', path, body),
    delete: (path) => request('DELETE', path),
    /** multipart/form-data upload (Fineract documents): text fields plus one file. */
    upload(path, fields, file) {
      const boundary = `----xmylo${randomBytes(12).toString('hex')}`;
      const safe = (v) => String(v).replace(/[\r\n"]/g, ' ');
      const parts = Object.entries(fields)
        .filter(([, v]) => v !== undefined && v !== null)
        .map(([k, v]) => Buffer.from(`--${boundary}\r\nContent-Disposition: form-data; name="${safe(k)}"\r\n\r\n${String(v)}\r\n`));
      parts.push(Buffer.from(`--${boundary}\r\nContent-Disposition: form-data; name="file"; filename="${safe(file.filename)}"\r\nContent-Type: ${file.type}\r\n\r\n`), file.data, Buffer.from(`\r\n--${boundary}--\r\n`));
      return request('POST', path, undefined, { type: `multipart/form-data; boundary=${boundary}`, data: Buffer.concat(parts) });
    }
  };
}
