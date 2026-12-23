// Minimal client for Fineract's self-service API. Only `self/` paths are ever called, always with the
// customer's own Keycloak access token, so Fineract applies that customer's permissions.
import http from 'node:http';
import https from 'node:https';

export class UpstreamError extends Error {
  constructor(status, body) {
    super(`Fineract answered ${status}`);
    this.status = status;
    this.body = body;
  }
}

export class UpstreamUnavailable extends Error {}

const SELF_PATH = /^self\/[a-z0-9/_-]+(\?[A-Za-z0-9=&,._%-]*)?$/i;

/**
 * @param {{ baseUrl: string, tenant: string, allowSelfSigned: boolean, timeoutMs?: number }} options
 */
export function createFineract({ baseUrl, tenant, allowSelfSigned, timeoutMs = 30000 }) {
  const base = new URL(baseUrl.endsWith('/') ? baseUrl : `${baseUrl}/`);
  const transport = base.protocol === 'https:' ? https : http;
  // Fineract ships with a self-signed certificate. Skipping verification is only for that local hop.
  const agent =
    base.protocol === 'https:'
      ? new https.Agent({ keepAlive: true, rejectUnauthorized: !allowSelfSigned })
      : new http.Agent({ keepAlive: true });

  /**
   * @param {string} method
   * @param {string} path  e.g. `self/clients/2`
   * @param {{ token?: string | (() => Promise<string>), body?: unknown, idempotencyKey?: string }} [options]
   *        token: the access token, or a function that returns a fresh one
   */
  async function request(method, path, { token, body, idempotencyKey } = {}) {
    if (!SELF_PATH.test(path)) {
      throw new Error(`Refusing non self-service path: ${path}`);
    }
    const accessToken = typeof token === 'function' ? await token() : token;
    const url = new URL(path, base);
    const payload = body === undefined ? undefined : Buffer.from(JSON.stringify(body));
    const headers = {
      Accept: 'application/json',
      'Fineract-Platform-TenantId': tenant
    };
    if (accessToken) headers.Authorization = `Bearer ${accessToken}`;
    if (payload) {
      headers['Content-Type'] = 'application/json';
      headers['Content-Length'] = String(payload.length);
    }
    if (idempotencyKey) headers['Idempotency-Key'] = idempotencyKey;

    return new Promise((resolve, reject) => {
      const req = transport.request(url, { method, headers, agent, timeout: timeoutMs }, (res) => {
        const chunks = [];
        let size = 0;
        res.on('data', (chunk) => {
          size += chunk.length;
          if (size > 8 * 1024 * 1024) {
            req.destroy(new Error('Upstream response too large'));
            return;
          }
          chunks.push(chunk);
        });
        res.on('end', () => {
          const text = Buffer.concat(chunks).toString('utf8');
          let data = null;
          if (text) {
            try {
              data = JSON.parse(text);
            } catch {
              data = null;
            }
          }
          if (res.statusCode >= 200 && res.statusCode < 300) resolve(data);
          else reject(new UpstreamError(res.statusCode, data));
        });
      });
      req.on('timeout', () => req.destroy(new Error('Upstream timed out')));
      req.on('error', (error) => reject(new UpstreamUnavailable(error.message)));
      if (payload) req.write(payload);
      req.end();
    });
  }

  return {
    get: (path, options) => request('GET', path, options),
    post: (path, body, options) => request('POST', path, { ...options, body }),
    put: (path, body, options) => request('PUT', path, { ...options, body }),
    delete: (path, options) => request('DELETE', path, options)
  };
}
