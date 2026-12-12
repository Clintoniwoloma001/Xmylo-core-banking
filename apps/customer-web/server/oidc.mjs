// OpenID Connect client for Keycloak, standard library only. This server is a confidential client:
// it runs the authorization code flow with PKCE and keeps every token on the server side.
//
// Two base URLs, because the browser and this server may reach Keycloak at different addresses:
//   issuer       what the browser uses and what tokens name as `iss` (e.g. http://localhost:4203/realms/xmylo)
//   internalUrl  what this server uses for back-channel calls (e.g. http://keycloak:8080/realms/xmylo)
import { createHash, createPublicKey, randomBytes, verify } from 'node:crypto';

/** Keycloak no longer accepts the refresh token: the sign-in has ended (signed out, timed out, disabled). */
export class SessionEnded extends Error {}
/** Keycloak could not be reached or answered with something unexpected. */
export class IdentityUnavailable extends Error {}

const b64url = (buffer) => Buffer.from(buffer).toString('base64url');
export const randomToken = (bytes = 32) => b64url(randomBytes(bytes));
export const pkceChallenge = (verifier) => b64url(createHash('sha256').update(verifier).digest());

/**
 * @param {{ issuer: string, internalUrl?: string, clientId: string, clientSecret: string,
 *           fetchImpl?: typeof fetch, now?: () => number, timeoutMs?: number }} options
 */
export function createOidc({ issuer, internalUrl, clientId, clientSecret, fetchImpl = fetch, now = () => Date.now(), timeoutMs = 10_000 }) {
  const front = issuer.replace(/\/+$/, '');
  const back = (internalUrl || issuer).replace(/\/+$/, '');
  const endpoints = {
    authorize: `${front}/protocol/openid-connect/auth`,
    token: `${back}/protocol/openid-connect/token`,
    certs: `${back}/protocol/openid-connect/certs`,
    logout: `${back}/protocol/openid-connect/logout`
  };
  let keys = new Map();
  let keysFetchedAt = 0;

  async function post(url, form) {
    let res;
    try {
      res = await fetchImpl(url, {
        method: 'POST',
        headers: { 'Content-Type': 'application/x-www-form-urlencoded', Accept: 'application/json' },
        body: new URLSearchParams({ client_id: clientId, client_secret: clientSecret, ...form }),
        signal: AbortSignal.timeout(timeoutMs)
      });
    } catch (error) {
      throw new IdentityUnavailable(`Keycloak not reachable: ${error.message}`);
    }
    const body = await res.json().catch(() => ({}));
    return { status: res.status, body };
  }

  async function signingKey(kid) {
    if (!keys.has(kid) && now() - keysFetchedAt > 10_000) {
      keysFetchedAt = now();
      let res;
      try {
        res = await fetchImpl(endpoints.certs, { signal: AbortSignal.timeout(timeoutMs) });
      } catch (error) {
        throw new IdentityUnavailable(`Keycloak keys not reachable: ${error.message}`);
      }
      const { keys: list = [] } = await res.json().catch(() => ({}));
      keys = new Map(list.filter((k) => k.use !== 'enc' && k.kid).map((k) => [k.kid, createPublicKey({ key: k, format: 'jwk' })]));
    }
    return keys.get(kid);
  }

  /** Checks an ID token's signature and claims and returns the claims. */
  async function verifyIdToken(idToken, { nonce } = {}) {
    const parts = String(idToken ?? '').split('.');
    if (parts.length !== 3) throw new IdentityUnavailable('ID token is not a JWT');
    let header;
    let claims;
    try {
      header = JSON.parse(Buffer.from(parts[0], 'base64url').toString('utf8'));
      claims = JSON.parse(Buffer.from(parts[1], 'base64url').toString('utf8'));
    } catch {
      throw new IdentityUnavailable('ID token could not be read');
    }
    const key = await signingKey(header.kid);
    if (!key) throw new IdentityUnavailable('ID token signed with an unknown key');
    const data = Buffer.from(`${parts[0]}.${parts[1]}`);
    const signature = Buffer.from(parts[2], 'base64url');
    const ok =
      header.alg === 'RS256'
        ? verify('RSA-SHA256', data, key, signature)
        : header.alg === 'ES256'
          ? verify('sha256', data, { key, dsaEncoding: 'ieee-p1363' }, signature)
          : false;
    if (!ok) throw new IdentityUnavailable('ID token signature is not valid');
    const t = Math.floor(now() / 1000);
    const audiences = Array.isArray(claims.aud) ? claims.aud : [claims.aud];
    if (claims.iss !== front) throw new IdentityUnavailable(`ID token issuer ${claims.iss} is not ${front}`);
    if (!audiences.includes(clientId) || (claims.azp && claims.azp !== clientId)) throw new IdentityUnavailable('ID token is for another app');
    if (typeof claims.exp !== 'number' || claims.exp < t - 30) throw new IdentityUnavailable('ID token has expired');
    if (nonce !== undefined && claims.nonce !== nonce) throw new IdentityUnavailable('ID token nonce does not match');
    if (typeof claims.sub !== 'string' || !claims.sub) throw new IdentityUnavailable('ID token has no subject');
    return claims;
  }

  /** Tokens from a token endpoint answer, with absolute expiry times. */
  function held(body) {
    const t = now();
    return {
      accessToken: body.access_token,
      accessExpiresAt: t + Number(body.expires_in || 60) * 1000,
      refreshToken: body.refresh_token,
      refreshExpiresAt: body.refresh_expires_in ? t + Number(body.refresh_expires_in) * 1000 : Infinity,
      refreshedAt: t,
      idToken: body.id_token
    };
  }

  return {
    endpoints,

    /** The Keycloak sign-in page address for one attempt. */
    authorizationUrl({ redirectUri, state, nonce, verifier, prompt = 'login', loginHint, action }) {
      const url = new URL(endpoints.authorize);
      const params = {
        client_id: clientId,
        response_type: 'code',
        scope: 'openid',
        redirect_uri: redirectUri,
        state,
        nonce,
        code_challenge: pkceChallenge(verifier),
        code_challenge_method: 'S256',
        prompt
      };
      if (loginHint) params.login_hint = loginHint;
      if (action) params.kc_action = action;
      for (const [k, v] of Object.entries(params)) url.searchParams.set(k, v);
      return url.toString();
    },

    /** Swaps the one-time code for tokens and checks the ID token. */
    async exchange({ code, verifier, redirectUri, nonce }) {
      const { status, body } = await post(endpoints.token, {
        grant_type: 'authorization_code',
        code,
        code_verifier: verifier,
        redirect_uri: redirectUri
      });
      if (status !== 200 || !body.access_token || !body.id_token) {
        throw new IdentityUnavailable(`code exchange failed: ${status} ${body.error ?? ''}`);
      }
      const claims = await verifyIdToken(body.id_token, { nonce });
      return { tokens: held(body), claims };
    },

    /** New tokens from the refresh token. Keycloak issues a new refresh token each time and the old one stops working. */
    async refresh(refreshToken) {
      const { status, body } = await post(endpoints.token, { grant_type: 'refresh_token', refresh_token: refreshToken });
      if (status === 400 || status === 401) throw new SessionEnded(body.error_description || body.error || 'refresh refused');
      if (status !== 200 || !body.access_token) throw new IdentityUnavailable(`refresh failed: ${status}`);
      return held(body);
    },

    /** Ends the Keycloak session behind these tokens, so the sign-in cannot be resumed anywhere. */
    async endSession(refreshToken) {
      if (!refreshToken) return;
      await post(endpoints.logout, { refresh_token: refreshToken });
    },

    verifyIdToken
  };
}
