// Keycloak, as the hub uses it:
//  - an admin client, with the hub's own service account (realm-management: manage-users, view-users,
//    query-users), to create a new customer's sign-in when they open an account online;
//  - a verifier for staff access tokens, so the staff console can call the hub as the signed-in staff member.
import { createPublicKey, verify } from 'node:crypto';
import { ClientError } from './errors.mjs';

export function createKeycloakAdmin({ baseUrl, realm, token, fetchImpl = fetch }) {
  const base = new URL(`admin/realms/${realm}/`, baseUrl.endsWith('/') ? baseUrl : `${baseUrl}/`);
  async function call(method, path, body) {
    const res = await fetchImpl(new URL(path, base), {
      method,
      headers: { Authorization: `Bearer ${await token()}`, Accept: 'application/json', ...(body !== undefined ? { 'Content-Type': 'application/json' } : {}) },
      body: body !== undefined ? JSON.stringify(body) : undefined,
      signal: AbortSignal.timeout(20_000)
    });
    const text = await res.text();
    let data = null;
    try {
      data = text ? JSON.parse(text) : null;
    } catch {
      data = text;
    }
    return { status: res.status, data, location: res.headers.get('location') };
  }
  const fail = (what, r) => new Error(`Keycloak ${what} failed (${r.status}): ${typeof r.data === 'string' ? r.data.slice(0, 200) : JSON.stringify(r.data ?? '').slice(0, 200)}`);

  return {
    async findUser(username) {
      const r = await call('GET', `users?username=${encodeURIComponent(username)}&exact=true&briefRepresentation=true`);
      if (r.status !== 200) throw fail('user search', r);
      return r.data?.[0] ?? null;
    },
    async emailTaken(email) {
      const r = await call('GET', `users?email=${encodeURIComponent(email)}&exact=true&briefRepresentation=true`);
      if (r.status !== 200) throw fail('email search', r);
      return (r.data ?? []).length > 0;
    },
    /** Creates a user and returns their ID (the `sub` in their tokens). */
    async createUser({ username, email, firstName, lastName, enabled, requiredActions = [] }) {
      const r = await call('POST', 'users', { username, email, firstName, lastName, enabled, emailVerified: false, requiredActions });
      if (r.status === 409) throw new ClientError(409, 'This username or email is already used. Choose another.', { code: 'USERNAME_TAKEN', field: 'username' });
      if (r.status !== 201) throw fail('create user', r);
      const id = r.location?.split('/').pop();
      if (!id) throw new Error('Keycloak did not say which user it created.');
      return id;
    },
    /** Sets the password; Keycloak checks its password policy and says what is wrong. */
    async setPassword(id, password) {
      const r = await call('PUT', `users/${id}/reset-password`, { type: 'password', value: password, temporary: false });
      if (r.status === 400) {
        const why = r.data?.error_description ?? r.data?.errorMessage ?? r.data?.error ?? 'It does not meet the password rules.';
        throw new ClientError(400, `Choose a different password: ${String(why).replace(/^invalidPassword\w*Message$/, 'it does not meet the password rules')}.`, { code: 'PASSWORD_POLICY', field: 'password' });
      }
      if (r.status !== 204) throw fail('set password', r);
    },
    async addRealmRole(id, roleName) {
      const avail = await call('GET', `users/${id}/role-mappings/realm/available`);
      if (avail.status !== 200) throw fail('read roles', avail);
      const role = (avail.data ?? []).find((x) => x.name === roleName);
      if (!role) {
        const has = await call('GET', `users/${id}/role-mappings/realm`);
        if ((has.data ?? []).some((x) => x.name === roleName)) return;
        throw new Error(`Keycloak role "${roleName}" is missing.`);
      }
      const r = await call('POST', `users/${id}/role-mappings/realm`, [role]);
      if (r.status !== 204) throw fail('add role', r);
    },
    async setEnabled(id, enabled) {
      const r = await call('PUT', `users/${id}`, { enabled });
      if (r.status !== 204) throw fail('enable user', r);
    },
    async deleteUser(id) {
      const r = await call('DELETE', `users/${id}`);
      if (![204, 404].includes(r.status)) throw fail('delete user', r);
    }
  };
}

/**
 * Checks a Keycloak access token: signature (realm keys), issuer, expiry, the client it was issued to, and a
 * realm role. Returns the claims.
 */
export function createTokenVerifier({ jwksUrl, issuer, clients, role, fetchImpl = fetch, now = () => Date.now() }) {
  let keys = new Map();
  let fetchedAt = 0;
  async function key(kid) {
    if (!keys.has(kid) && now() - fetchedAt > 30_000) {
      const res = await fetchImpl(jwksUrl, { signal: AbortSignal.timeout(10_000) });
      const list = (await res.json())?.keys ?? [];
      keys = new Map(list.filter((k) => k.use !== 'enc' && k.kid).map((k) => [k.kid, createPublicKey({ key: k, format: 'jwk' })]));
      fetchedAt = now();
    }
    return keys.get(kid);
  }
  return async function check(authorization) {
    const token = /^Bearer (.+)$/.exec(String(authorization ?? ''))?.[1];
    const parts = token?.split('.') ?? [];
    if (parts.length !== 3) throw new ClientError(401, 'Sign in again.', { code: 'NO_TOKEN' });
    let header;
    let claims;
    try {
      header = JSON.parse(Buffer.from(parts[0], 'base64url').toString('utf8'));
      claims = JSON.parse(Buffer.from(parts[1], 'base64url').toString('utf8'));
    } catch {
      throw new ClientError(401, 'Sign in again.', { code: 'BAD_TOKEN' });
    }
    const k = header.alg === 'RS256' ? await key(header.kid) : null;
    if (!k || !verify('RSA-SHA256', Buffer.from(`${parts[0]}.${parts[1]}`), k, Buffer.from(parts[2], 'base64url'))) throw new ClientError(401, 'Sign in again.', { code: 'BAD_TOKEN' });
    const t = Math.floor(now() / 1000);
    if (claims.iss !== issuer || typeof claims.exp !== 'number' || claims.exp < t || !clients.includes(claims.azp)) throw new ClientError(401, 'Sign in again.', { code: 'BAD_TOKEN' });
    if (!(claims.realm_access?.roles ?? []).includes(role)) throw new ClientError(403, 'Staff only.', { code: 'NOT_STAFF' });
    return claims;
  };
}
