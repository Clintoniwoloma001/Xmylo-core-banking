// JSON API for the customer app. Every call is checked here and turned into a Fineract self-service call
// on the customer's own behalf: the browser never sees a token or talks to Fineract or Keycloak's back channel.
//
// Sign-in is Keycloak (password plus a code from an authenticator app). Money only moves after the
// customer's transfer PIN, or their fingerprint / face on a device they registered, approves that transfer.
import { createHash } from 'node:crypto';
import { UpstreamError, UpstreamUnavailable } from './fineract.mjs';
import { IdentityUnavailable, SessionEnded, randomToken } from './oidc.mjs';
import { PIN, pinProblem } from './security-store.mjs';
import { ALGORITHMS, WebAuthnError, b64urlOf, verifyAssertion, verifyRegistration } from './webauthn.mjs';
import { isEmail } from './mail.mjs';
import { ServiceError } from './services.mjs';
import { registerChannels } from './channels.mjs';
import { ClientError } from './errors.mjs';
import { createLimiter } from './limits.mjs';

export const COOKIE = 'xmylo_sid';
const LOGIN_COOKIE = 'xmylo_login';
const DATE_FORMAT = 'dd MMMM yyyy';
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;
const AMOUNT = /^\d{1,12}(\.\d{1,2})?$/;
const KINDS = ['own', 'beneficiary', 'external', 'bill', 'instruction', 'approve'];

export const LIMITS = {
  loginMs: 10 * 60_000, // to finish the Keycloak sign-in page
  reauthMs: 5 * 60_000, // a fresh sign-in allows a PIN reset for this long
  challengeMs: 2 * 60_000, // to answer a fingerprint / face prompt
  maxPasskeys: 5
};
const PURPOSES = {
  signin: { action: undefined, back: '/' },
  reauth: { action: undefined, back: '/profile' },
  password: { action: 'UPDATE_PASSWORD', back: '/profile' },
  authenticator: { action: 'CONFIGURE_TOTP', back: '/profile' }
};

class Redirect {
  constructor(location) {
    this.location = location;
  }
}

const invalid = (message, field) => new ClientError(400, message, field ? { field } : {});

// ---------------------------------------------------------------- helpers

export function isoDate(value) {
  if (!Array.isArray(value) || value.length < 3) return null;
  const [y, m, d] = value;
  return `${y}-${String(m).padStart(2, '0')}-${String(d).padStart(2, '0')}`;
}

/** Today in Lagos, in the form Fineract is told to expect (`dd MMMM yyyy`, English). */
export function fineractToday(now = new Date()) {
  return new Intl.DateTimeFormat('en-GB', {
    timeZone: 'Africa/Lagos',
    day: '2-digit',
    month: 'long',
    year: 'numeric'
  }).format(now);
}

function lagosIsoToday(now = new Date()) {
  return new Intl.DateTimeFormat('en-CA', { timeZone: 'Africa/Lagos' }).format(now);
}

function positiveId(value, field) {
  const n = typeof value === 'string' && /^\d{1,12}$/.test(value) ? Number(value) : value;
  if (!Number.isSafeInteger(n) || n <= 0) throw invalid('That account is not valid.', field);
  return n;
}

function amount(value, field, { max = 1e11 } = {}) {
  const text = typeof value === 'number' ? value.toFixed(2) : String(value ?? '').replace(/,/g, '').trim();
  if (!AMOUNT.test(text) || Number(text) <= 0 || Number(text) > max) {
    throw invalid('Enter an amount greater than zero, with at most two decimal places.', field);
  }
  return Number(text).toFixed(2);
}

function text(value, field, { min = 0, max, label }) {
  const s = typeof value === 'string' ? value.trim().replace(/\s+/g, ' ') : '';
  if (s.length < min) throw invalid(`Enter ${label}.`, field);
  if (s.length > max) throw invalid(`${label[0].toUpperCase()}${label.slice(1)} must be ${max} characters or fewer.`, field);
  if (/[\u0000-\u001f<>]/.test(s)) throw invalid(`${label[0].toUpperCase()}${label.slice(1)} has characters that are not allowed.`, field);
  return s;
}

const money = (n) => (typeof n === 'number' && Number.isFinite(n) ? Math.round(n * 100) / 100 : 0);

function savingsSummary(a) {
  return {
    id: a.id,
    kind: 'savings',
    accountNo: a.accountNo,
    product: a.productName,
    status: a.status?.value ?? '',
    active: !!a.status?.active,
    balance: money(a.accountBalance),
    currency: a.currency?.code ?? 'NGN'
  };
}

function loanSummary(a) {
  const s = a.status ?? {};
  return {
    id: a.id,
    kind: 'loan',
    accountNo: a.accountNo,
    product: a.productName,
    status: s.value ?? '',
    active: !!s.active,
    pendingApproval: !!s.pendingApproval,
    awaitingDisbursal: !!s.waitingForDisbursal,
    closed: !!(s.closed || s.closedObligationsMet || s.closedWrittenOff || s.closedRescheduled),
    principal: money(a.originalLoan ?? a.principal),
    balance: money(a.loanBalance),
    paid: money(a.amountPaid),
    inArrears: !!a.inArrears,
    currency: a.currency?.code ?? 'NGN'
  };
}

function savingsTransaction(t) {
  const type = t.transactionType ?? {};
  const credit =
    t.entryType === 'CREDIT' ||
    (t.entryType !== 'DEBIT' && !!(type.deposit || type.interestPosting || type.dividendPayout || type.amountRelease));
  return {
    id: t.id,
    date: isoDate(t.date),
    type: type.value ?? '',
    direction: credit ? 'in' : 'out',
    amount: money(t.amount),
    balance: money(t.runningBalance),
    reversed: !!t.reversed,
    description: t.transfer?.transferDescription || t.paymentDetailData?.paymentType?.name || ''
  };
}

function isAccrual(t) {
  return !!(t.transactionType?.accrual || t.type?.accrual);
}

// ---------------------------------------------------------------- errors from Fineract

function upstreamCode(body) {
  return String(body?.errors?.[0]?.userMessageGlobalisationCode || body?.userMessageGlobalisationCode || '');
}

function upstreamMessage(body) {
  const message = body?.errors?.[0]?.defaultUserMessage || body?.defaultUserMessage;
  return typeof message === 'string' && message.length < 300 ? message : null;
}

const FRIENDLY = [
  [/insufficient/i, "There isn't enough money in that account for this."],
  [/transfer\.?limit|limit\.exceed|exceeds?\.limit/i, 'This is more than the transfer limit you set for this beneficiary.'],
  [/beneficiary.*(duplicate|exist)|duplicate.*beneficiary|name.*(already|exists)/i, 'You already have a beneficiary with that name.'],
  [/(account|beneficiary).*(not\.?found|invalid)|invalid\.account/i, "We couldn't find a savings account with that number at that branch."],
  [/password/i, 'That password does not meet the rules. Use 12 to 50 characters with upper and lower case letters, a number and a symbol, no spaces, and no character twice in a row.'],
  [/principal|numberOfRepayments|repayments|loanTermFrequency/i, 'That amount or term is outside what this loan product allows.'],
  [/(account|savings).*(not\.?active|inactive|closed|blocked)/i, 'That account cannot be used for this right now. Please contact your branch.'],
  [/date.*(holiday|non\.?working)|holiday|working\.?day/i, 'The bank is closed today, so this cannot be processed. Try again on the next working day.']
];

function friendly(body, fallback) {
  const code = upstreamCode(body);
  const all = `${code} ${body?.errors?.map((e) => e.userMessageGlobalisationCode).join(' ') ?? ''}`;
  for (const [pattern, message] of FRIENDLY) if (pattern.test(all)) return message;
  return upstreamMessage(body) ?? fallback;
}

// ---------------------------------------------------------------- the API

/**
 * @param {{ fineract: ReturnType<typeof import('./fineract.mjs').createFineract>,
 *           oidc: ReturnType<typeof import('./oidc.mjs').createOidc>,
 *           sessions: ReturnType<typeof import('./sessions.mjs').createSessionStore>,
 *           store: ReturnType<typeof import('./security-store.mjs').openSecurityStore>,
 *           mailer: { send: (m: { to: string, subject: string, text: string }) => Promise<void> } | null,
 *           publicUrl: string, secureCookie: boolean, trustProxy: boolean, idleMs: number, absoluteMs: number,
 *           log?: (line: string) => void, now?: () => Date }} deps
 */
export function createApi(deps) {
  const { fineract, oidc, sessions, store, mailer, secureCookie, trustProxy, idleMs, absoluteMs } = deps;
  // The integration hub and compliance service; absent in tests and when a bank runs without them.
  const hub = deps.hub ?? null;
  const compliance = deps.compliance ?? null;
  const log = deps.log ?? ((line) => console.log(line));
  const now = deps.now ?? (() => new Date());
  const limiter = createLimiter({ limits: deps.limits, log });
  const publicUrl = new URL(deps.publicUrl);
  const redirectUri = new URL('/api/auth/callback', publicUrl).toString();
  const webauthn = { rpId: publicUrl.hostname, origins: [publicUrl.origin] };
  const receipts = new Map(); // session id -> Map(requestId -> receipt | Promise)
  const logins = new Map(); // state -> a Keycloak sign-in that has been started

  const sweeper = setInterval(() => {
    const t = now().getTime();
    for (const [state, login] of logins) if (t - login.startedAt > LIMITS.loginMs) logins.delete(state);
  }, 60_000);
  sweeper.unref();

  const routes = [];
  const route = (method, pattern, handler, { auth = true, maxBody = 16 * 1024 } = {}) => {
    const keys = [];
    const regex = new RegExp(
      '^' + pattern.replace(/:([a-z]+)/g, (_, key) => (keys.push(key), '([^/]+)')) + '$'
    );
    routes.push({ method, regex, keys, handler, auth, maxBody });
  };

  const self = (session) => ({ token: () => accessToken(session) });
  const clientPath = (session, suffix = '') => `self/clients/${session.clientId}${suffix}`;

  async function accounts(session) {
    const data = await fineract.get(clientPath(session, '/accounts'), self(session));
    return {
      savings: (data?.savingsAccounts ?? []).map(savingsSummary),
      loans: (data?.loanAccounts ?? []).map(loanSummary)
    };
  }

  // -------- Keycloak tokens

  /**
   * The session's access token, refreshed first when it is about to expire, or when the refresh token
   * might not outlast this app's idle timeout. Refreshes in one session run one at a time, because
   * Keycloak accepts each refresh token only once.
   */
  async function accessToken(session) {
    const t = now().getTime();
    const tokens = session.tokens;
    if (tokens.accessExpiresAt - t > 60_000 && tokens.refreshExpiresAt - t > idleMs + 60_000) return tokens.accessToken;
    session.refreshing ??= oidc
      .refresh(tokens.refreshToken)
      .then((fresh) => {
        session.tokens = { ...fresh, idToken: fresh.idToken ?? tokens.idToken };
      })
      .finally(() => {
        session.refreshing = null;
      });
    await session.refreshing;
    return session.tokens.accessToken;
  }

  // -------- sign-in with Keycloak

  const safeReturn = (value, fallback) =>
    typeof value === 'string' && value.length <= 200 && /^\/(?!\/|api\/|\\)[A-Za-z0-9\-._~!$&'()*+,;=:@%/?]*$/.test(value) ? value : fallback;
  const withNotice = (path, key, value) => `${path}${path.includes('?') ? '&' : '?'}${key}=${encodeURIComponent(value)}`;

  route(
    'GET',
    '/api/auth/login',
    ({ req, res, query }) => {
      const purpose = Object.hasOwn(PURPOSES, query.get('purpose') ?? 'signin') ? (query.get('purpose') ?? 'signin') : 'signin';
      let session = null;
      if (purpose !== 'signin') {
        session = sessions.touch(cookieValue(req, COOKIE));
        if (!session) return new Redirect('/login?error=expired');
      }
      const browser = /^[A-Za-z0-9_-]{43}$/.test(cookieValue(req, LOGIN_COOKIE) ?? '') ? cookieValue(req, LOGIN_COOKIE) : randomToken();
      const state = randomToken();
      const login = {
        purpose,
        browser,
        nonce: randomToken(),
        verifier: randomToken(48),
        returnTo: safeReturn(query.get('return'), PURPOSES[purpose].back),
        sessionId: session?.id ?? null,
        startedAt: now().getTime()
      };
      if (logins.size > 10_000) logins.delete(logins.keys().next().value);
      logins.set(state, login);
      // Lax, because the browser comes back from Keycloak's pages, which may be on another site.
      setCookie(res, LOGIN_COOKIE, browser, { maxAge: LIMITS.loginMs / 1000, sameSite: 'Lax', path: '/api/auth' });
      return new Redirect(
        oidc.authorizationUrl({
          redirectUri,
          state,
          nonce: login.nonce,
          verifier: login.verifier,
          loginHint: session?.loginName ?? session?.username,
          action: PURPOSES[purpose].action
        })
      );
    },
    { auth: false }
  );

  route(
    'GET',
    '/api/auth/callback',
    async ({ req, res, query }) => {
      const state = query.get('state') ?? '';
      const login = logins.get(state);
      logins.delete(state);
      const browser = cookieValue(req, LOGIN_COOKIE);
      if (!login || !browser || login.browser !== browser || now().getTime() - login.startedAt > LIMITS.loginMs) {
        return new Redirect('/login?error=expired');
      }
      if (query.get('error')) {
        // Keycloak sends people back with an error when they cancel an account action or the sign-in fails.
        if (login.purpose !== 'signin') return new Redirect(withNotice(login.returnTo, 'security', 'cancelled'));
        return new Redirect(`/login?error=${query.get('error') === 'temporarily_unavailable' ? 'unavailable' : 'denied'}`);
      }
      let exchanged;
      try {
        exchanged = await oidc.exchange({ code: query.get('code') ?? '', verifier: login.verifier, redirectUri, nonce: login.nonce });
      } catch (error) {
        log(`sign-in failed: ${error.message}`);
        return new Redirect(login.purpose === 'signin' ? '/login?error=unavailable' : withNotice(login.returnTo, 'security', 'failed'));
      }
      const { tokens, claims } = exchanged;
      const authAt = typeof claims.auth_time === 'number' ? claims.auth_time * 1000 : 0;

      if (login.purpose !== 'signin') {
        const session = sessions.touch(login.sessionId);
        if (!session) {
          oidc.endSession(tokens.refreshToken).catch(() => {});
          return new Redirect('/login?error=expired');
        }
        if (claims.sub !== session.username || authAt < login.startedAt - 5_000) {
          log(`re-authentication refused user=${session.username} got=${claims.sub}`);
          return new Redirect(withNotice(login.returnTo, 'security', 'wrong-user'));
        }
        session.tokens = tokens;
        if (login.purpose === 'reauth') {
          session.pinResetUntil = now().getTime() + LIMITS.reauthMs;
          return new Redirect(withNotice(login.returnTo, 'security', 'reauthenticated'));
        }
        const status = query.get('kc_action_status');
        if (status !== 'success') return new Redirect(withNotice(login.returnTo, 'security', 'cancelled'));
        const what = login.purpose === 'password' ? 'password' : 'authenticator';
        store.record(session.username, `${what}_changed`);
        alert(session, `Your Xmylo ${what === 'password' ? 'password was changed' : 'authenticator app was added'}`,
          what === 'password'
            ? 'The password for your Xmylo internet banking was just changed.'
            : 'A new authenticator app can now give sign-in codes for your Xmylo internet banking.');
        return new Redirect(withNotice(login.returnTo, 'security', `${what}-changed`));
      }

      // Only logins linked to a customer record may use internet banking. Keycloak already turns staff
      // away; Fineract refuses self-service calls from staff too.
      let client = null;
      try {
        client = await linkedClient(tokens.accessToken);
      } catch (error) {
        if (!(error instanceof UpstreamError) || ![401, 403].includes(error.status)) {
          log(`sign-in failed: Fineract ${error.message}`);
          oidc.endSession(tokens.refreshToken).catch(() => {});
          return new Redirect('/login?error=unavailable');
        }
      }
      if (!client) {
        log(`sign-in refused: no customer record for user=${claims.sub}`);
        oidc.endSession(tokens.refreshToken).catch(() => {});
        return new Redirect('/login?error=not-customer');
      }
      const clientId = client.id;
      const old = sessions.touch(cookieValue(req, COOKIE));
      if (old) endSession(old);
      const session = sessions.create({
        username: claims.sub,
        // What the customer types to sign in. Online sign-ups have a generated subject, so this differs.
        loginName: typeof claims.preferred_username === 'string' ? claims.preferred_username : claims.sub,
        clientId,
        displayName: client.displayName || [claims.given_name, claims.family_name].filter(Boolean).join(' ') || claims.sub,
        email: isEmail(claims.email) ? claims.email : null,
        tokens
      });
      setCookie(res, COOKIE, session.id, { maxAge: Math.floor(absoluteMs / 1000) });
      setCookie(res, LOGIN_COOKIE, '', { maxAge: 0, sameSite: 'Lax', path: '/api/auth' });
      log(`sign-in ok user=${session.username}`);
      return new Redirect(login.returnTo);
    },
    { auth: false }
  );

  /**
   * The customer record this login is linked to, or null. Fineract's own list (self/clients) fails on
   * PostgreSQL in this Fineract build (it compares a bigint column with a text parameter), so the
   * customer's own accounts name the record instead, and self/clients/{id} confirms the link:
   * Fineract answers it only for records linked to this login.
   */
  async function linkedClient(token) {
    const candidates = [];
    try {
      const list = await fineract.get('self/clients', { token });
      for (const c of list?.pageItems ?? []) if (c?.active !== false) candidates.push(c.id);
    } catch (error) {
      if (!(error instanceof UpstreamError) || [401, 403].includes(error.status)) throw error;
    }
    if (!candidates.length) {
      const template = await fineract.get('self/accounttransfers/template', { token });
      for (const o of [...(template?.fromAccountOptions ?? []), ...(template?.toAccountOptions ?? [])]) candidates.push(o?.clientId);
    }
    for (const id of new Set(candidates.filter((id) => Number.isSafeInteger(id) && id > 0))) {
      try {
        const record = await fineract.get(`self/clients/${id}`, { token });
        if (record?.id === id) return record;
      } catch (error) {
        if (!(error instanceof UpstreamError) || ![403, 404].includes(error.status)) throw error;
      }
    }
    return null;
  }

  route('GET', '/api/session', ({ session }) => sessionView(session));

  route('DELETE', '/api/session', ({ session, res }) => {
    endSession(session);
    setCookie(res, COOKIE, '', { maxAge: 0 });
    return { signedOut: true };
  });

  /** Ends this app's session and the Keycloak session behind it. */
  function endSession(session) {
    sessions.destroy(session.id);
    receipts.delete(session.id);
    oidc.endSession(session.tokens?.refreshToken).catch((error) => log(`keycloak sign-out failed: ${error.message}`));
  }

  function sessionView(session) {
    const pin = store.pinStatus(session.username);
    return {
      stage: 'ready',
      customer: { name: session.displayName, username: session.username, loginName: session.loginName ?? session.username },
      security: { pinSet: pin.set, pinLocked: pin.locked, biometrics: store.passkeys(session.username).length },
      expiresAt: new Date(sessions.expiresAt(session)).toISOString()
    };
  }

  // -------- security: transfer PIN and fingerprint / face sign-off

  /** Sends a security email without holding up the request. */
  function alert(session, subject, line) {
    if (!mailer || !session.email) return;
    mailer
      .send({
        to: session.email,
        subject,
        text:
          `Hello ${session.displayName},\n\n${line}\n\n` +
          `When: ${new Intl.DateTimeFormat('en-GB', { timeZone: 'Africa/Lagos', dateStyle: 'medium', timeStyle: 'short' }).format(now())} (Lagos time)\n\n` +
          "If this wasn't you, call your branch straight away. Xmylo will never ask for your PIN, password or codes."
      })
      .catch((error) => log(`security email not sent: ${error.message}`));
  }

  function securityView(session) {
    return {
      pin: store.pinStatus(session.username),
      pinLength: PIN.length,
      biometrics: store.passkeys(session.username),
      canResetPin: (session.pinResetUntil ?? 0) > now().getTime()
    };
  }

  route('GET', '/api/security', ({ session }) => securityView(session));

  route('POST', '/api/pin', async ({ session, body }) => {
    const username = session.username;
    const pin = typeof body?.pin === 'string' ? body.pin : '';
    const problem = pinProblem(pin);
    if (problem) throw invalid(problem, 'pin');
    const status = store.pinStatus(username);
    let event = 'pin_set';
    if (status.set) {
      const resetAllowed = (session.pinResetUntil ?? 0) > now().getTime();
      if (resetAllowed) {
        event = 'pin_reset';
        session.pinResetUntil = 0;
      } else if (status.locked || typeof body?.currentPin !== 'string') {
        throw new ClientError(403, 'Sign in again to reset your PIN.', { code: 'REAUTH_REQUIRED' });
      } else {
        await pinCheck(session, body.currentPin, 'currentPin');
        event = 'pin_changed';
      }
    }
    await store.setPin(username, pin);
    store.record(username, event);
    log(`${event} user=${username}`);
    alert(session, event === 'pin_set' ? 'Your Xmylo transfer PIN is set' : 'Your Xmylo transfer PIN was changed',
      event === 'pin_set' ? 'You set a transfer PIN for your Xmylo internet banking.' : 'The transfer PIN for your Xmylo internet banking was just changed.');
    return securityView(session);
  });

  /** Checks the PIN and turns a wrong or locked PIN into a message for the customer. */
  async function pinCheck(session, pin, field = 'pin') {
    const result = await store.checkPin(session.username, pin);
    if (result.ok) return;
    if (result.reason === 'none') throw new ClientError(403, 'Set up your transfer PIN first.', { code: 'PIN_REQUIRED' });
    store.record(session.username, result.reason === 'locked' ? 'pin_locked' : 'pin_wrong');
    if (result.reason === 'locked') {
      if (result.justLocked) {
        log(`pin locked user=${session.username}`);
        alert(session, 'Your Xmylo transfer PIN is locked', 'Your transfer PIN was entered wrongly 3 times, so it is now locked. Sign in to internet banking and reset it in Profile.');
      }
      throw new ClientError(423, 'Your PIN is locked after too many wrong tries. Reset it in Profile, under Security.', { code: 'PIN_LOCKED' });
    }
    const n = result.triesLeft;
    throw new ClientError(422, `That PIN isn't right. You have ${n} ${n === 1 ? 'try' : 'tries'} left.`, { field, code: 'PIN_WRONG' });
  }

  route('POST', '/api/biometrics/options', async ({ session, body }) => {
    const existing = store.passkeys(session.username);
    if (existing.length >= LIMITS.maxPasskeys) throw invalid(`You can register up to ${LIMITS.maxPasskeys} devices. Remove one first.`);
    await pinCheck(session, typeof body?.pin === 'string' ? body.pin : '');
    const challenge = randomToken();
    session.registration = { challenge, expiresAt: now().getTime() + LIMITS.challengeMs };
    return {
      challenge,
      rp: { id: webauthn.rpId, name: 'Xmylo' },
      user: { id: b64urlOf(createHash('sha256').update(`xmylo:${session.username}`).digest()), name: session.username, displayName: session.displayName },
      pubKeyCredParams: ALGORITHMS.map((alg) => ({ type: 'public-key', alg })),
      authenticatorSelection: { authenticatorAttachment: 'platform', userVerification: 'required', residentKey: 'discouraged' },
      excludeCredentials: existing.map((k) => ({ type: 'public-key', id: k.id })),
      attestation: 'none',
      timeout: LIMITS.challengeMs
    };
  });

  route('POST', '/api/biometrics', ({ session, body }) => {
    const pending = session.registration;
    session.registration = null;
    if (!pending || pending.expiresAt < now().getTime()) throw new ClientError(422, 'That took too long. Please try again.', { code: 'BIOMETRIC_RETRY' });
    const label = text(body?.label ?? '', 'label', { max: 40, label: 'the device name' }) || 'This device';
    let key;
    try {
      key = verifyRegistration(body?.credential, { challenge: pending.challenge, ...webauthn });
    } catch (error) {
      if (!(error instanceof WebAuthnError)) throw error;
      log(`biometric registration refused user=${session.username}: ${error.message}`);
      throw new ClientError(422, "We couldn't set up this device. Please try again.", { code: 'BIOMETRIC_RETRY' });
    }
    try {
      store.addPasskey(session.username, { ...key, label });
    } catch {
      throw new ClientError(409, 'This device is already set up.');
    }
    store.record(session.username, 'biometric_added', label);
    log(`biometric added user=${session.username}`);
    alert(session, 'A device can now approve your Xmylo transfers', `"${label}" can now approve transfers with a fingerprint, face or screen lock.`);
    return securityView(session);
  });

  route('DELETE', '/api/biometrics/:id', ({ session, params }) => {
    const label = store.removePasskey(session.username, String(params.id));
    if (!label) throw new ClientError(404, "We couldn't find that device.");
    store.record(session.username, 'biometric_removed', label);
    alert(session, 'A device can no longer approve your Xmylo transfers', `"${label}" was removed and can no longer approve transfers.`);
    return securityView(session);
  });

  // -------- accounts

  route('GET', '/api/overview', async ({ session }) => {
    const [client, all] = await Promise.all([
      fineract.get(clientPath(session), self(session)),
      accounts(session)
    ]);
    const activeSavings = all.savings.filter((a) => a.active);
    const details = await Promise.all(
      activeSavings.slice(0, 4).map((a) =>
        fineract.get(`self/savingsaccounts/${a.id}?associations=transactions`, self(session)).catch(() => null)
      )
    );
    const recent = details
      .flatMap((d, i) =>
        (d?.transactions ?? [])
          .filter((t) => !isAccrual(t) && !t.reversed)
          .map((t) => ({ ...savingsTransaction(t), accountId: activeSavings[i].id, accountNo: activeSavings[i].accountNo }))
      )
      .sort((a, b) => (b.date ?? '').localeCompare(a.date ?? '') || b.id - a.id)
      .slice(0, 6);
    return {
      customer: { name: client?.displayName, firstName: client?.firstname || client?.displayName, branch: client?.officeName },
      totalSavings: money(activeSavings.reduce((sum, a) => sum + a.balance, 0)),
      totalLoans: money(all.loans.filter((l) => l.active).reduce((sum, l) => sum + l.balance, 0)),
      savings: all.savings.filter((a) => !a.status.toLowerCase().includes('closed')),
      loans: all.loans.filter((l) => !l.closed),
      recent
    };
  });

  route('GET', '/api/savings/:id', async ({ session, params }) => {
    const id = positiveId(params.id, 'id');
    const a = await fineract.get(`self/savingsaccounts/${id}?associations=transactions`, self(session));
    return {
      id: a.id,
      accountNo: a.accountNo,
      product: a.savingsProductName,
      status: a.status?.value ?? '',
      active: !!a.status?.active,
      currency: a.currency?.code ?? 'NGN',
      balance: money(a.summary?.accountBalance),
      available: money(a.summary?.availableBalance ?? a.summary?.accountBalance),
      interestRate: a.nominalAnnualInterestRate ?? null,
      openedOn: isoDate(a.timeline?.activatedOnDate),
      totals: {
        deposits: money(a.summary?.totalDeposits),
        withdrawals: money(a.summary?.totalWithdrawals),
        interest: money(a.summary?.totalInterestPosted)
      },
      transactions: (a.transactions ?? []).filter((t) => !isAccrual(t)).map(savingsTransaction)
    };
  });

  route('GET', '/api/loans/:id', async ({ session, params }) => {
    const id = positiveId(params.id, 'id');
    const l = await fineract.get(`self/loans/${id}?associations=repaymentSchedule,transactions`, self(session));
    const s = l.status ?? {};
    const periods = (l.repaymentSchedule?.periods ?? []).filter((p) => p.period);
    const next = periods.find((p) => !p.complete);
    return {
      id: l.id,
      accountNo: l.accountNo,
      product: l.loanProductName,
      status: s.value ?? '',
      active: !!s.active,
      pendingApproval: !!s.pendingApproval,
      awaitingDisbursal: !!s.waitingForDisbursal,
      closed: !!(s.closed || s.closedObligationsMet),
      currency: l.currency?.code ?? 'NGN',
      principal: money(l.approvedPrincipal || l.principal),
      annualInterestRate: l.annualInterestRate ?? null,
      numberOfRepayments: l.numberOfRepayments,
      repaymentEvery: l.repaymentEvery,
      repaymentFrequency: l.repaymentFrequencyType?.value ?? '',
      submittedOn: isoDate(l.timeline?.submittedOnDate),
      disbursedOn: isoDate(l.timeline?.actualDisbursementDate),
      maturesOn: isoDate(l.timeline?.expectedMaturityDate),
      inArrears: !!l.inArrears,
      summary: l.summary
        ? {
            outstanding: money(l.summary.totalOutstanding),
            principalOutstanding: money(l.summary.principalOutstanding),
            interestOutstanding: money(l.summary.interestOutstanding),
            overdue: money(l.summary.totalOverdue),
            paid: money(l.summary.totalRepayment),
            expected: money(l.summary.totalExpectedRepayment)
          }
        : null,
      nextDue: next && s.active ? { date: isoDate(next.dueDate), amount: money(next.totalOutstandingForPeriod ?? next.totalDueForPeriod) } : null,
      schedule: periods.map((p) => ({
        number: p.period,
        dueDate: isoDate(p.dueDate),
        principal: money(p.principalDue ?? p.principalOriginalDue),
        interest: money(p.interestDue ?? p.interestOriginalDue),
        fees: money((p.feeChargesDue ?? 0) + (p.penaltyChargesDue ?? 0)),
        total: money(p.totalDueForPeriod),
        paid: money(p.totalPaidForPeriod),
        outstanding: money(p.totalOutstandingForPeriod),
        balance: money(p.principalLoanBalanceOutstanding),
        complete: !!p.complete,
        overdue: (p.totalOverdue ?? 0) > 0
      })),
      transactions: (l.transactions ?? [])
        .filter((t) => !isAccrual(t))
        .map((t) => ({
          id: t.id,
          date: isoDate(t.date),
          type: t.type?.value ?? '',
          amount: money(t.amount),
          principal: money(t.principalPortion),
          interest: money(t.interestPortion),
          balance: money(t.outstandingLoanBalance),
          reversed: !!t.manuallyReversed
        }))
    };
  });

  // -------- transfers

  async function transferOptions(session) {
    const [own, tpt, beneficiaries, all] = await Promise.all([
      fineract.get('self/accounttransfers/template', self(session)),
      fineract.get('self/accounttransfers/template?type=tpt', self(session)).catch(() => ({ toAccountOptions: [] })),
      fineract.get('self/beneficiaries/tpt', self(session)).catch(() => []),
      accounts(session)
    ]);
    const savingsById = new Map(all.savings.map((a) => [a.id, a]));
    const loansById = new Map(all.loans.map((a) => [a.id, a]));
    // Joint accounts this customer owns need the other holder too: payments from them are instructions.
    const restricted = new Set(hub ? (await hub.restricted(session.clientId).catch(() => ({ accountIds: [] }))).accountIds : []);
    const from = (own?.fromAccountOptions ?? [])
      .filter((o) => o.accountType?.id === 2 && savingsById.get(o.accountId)?.active && !restricted.has(o.accountId))
      .map((o) => ({ option: o, account: savingsById.get(o.accountId) }));
    const ownTargets = (own?.toAccountOptions ?? [])
      .map((o) => {
        const account = o.accountType?.id === 2 ? savingsById.get(o.accountId) : loansById.get(o.accountId);
        return account && account.active ? { option: o, account } : null;
      })
      .filter(Boolean);
    const tptByNumber = new Map((tpt?.toAccountOptions ?? []).filter((o) => o.accountType?.id === 2).map((o) => [o.accountNo, o]));
    const payees = (Array.isArray(beneficiaries) ? beneficiaries : [])
      .map((b) => ({ beneficiary: b, option: tptByNumber.get(b.accountNumber) }))
      .filter((p) => p.option);
    return { from, ownTargets, payees };
  }

  route('GET', '/api/transfers/options', async ({ session }) => {
    const { from, ownTargets, payees } = await transferOptions(session);
    return {
      from: from.map(({ account }) => account),
      own: ownTargets.map(({ account }) => account),
      beneficiaries: payees.map(({ beneficiary, option }) => ({
        id: beneficiary.id,
        accountId: option.accountId,
        name: beneficiary.name,
        accountNo: option.accountNo,
        holder: option.clientName,
        transferLimit: beneficiary.transferLimit ?? null
      }))
    };
  });

  /** The transfer the customer asked for, checked for shape. Who may receive it is checked against Fineract later. */
  function parseTransfer(body) {
    const requestId = typeof body?.requestId === 'string' && UUID.test(body.requestId) ? body.requestId.toLowerCase() : null;
    if (!requestId) throw invalid('This transfer is missing its reference. Reload the page and try again.');
    const kind = KINDS.includes(body?.kind) ? body.kind : null;
    if (!kind) throw invalid('Choose who to send money to.', 'kind');
    if (kind === 'approve') {
      const instructionId = typeof body?.instructionId === 'string' && UUID.test(body.instructionId) ? body.instructionId.toLowerCase() : null;
      if (!instructionId) throw invalid('That payment is not valid.', 'instructionId');
      return { requestId, kind, instructionId };
    }
    const fromAccountId = positiveId(body?.fromAccountId, 'fromAccountId');
    if (kind === 'external' || kind === 'instruction') {
      const bankCode = text(body?.bankCode, 'bankCode', { min: 1, max: 12, label: 'the bank' });
      const accountNumber = String(body?.accountNumber ?? '').replace(/\s+/g, '');
      if (!/^\d{6,12}$/.test(accountNumber)) throw invalid('Enter the account number.', 'accountNumber');
      const value = amount(body?.amount, 'amount');
      const narration = text(body?.narration ?? '', 'narration', { max: 100, label: 'the description' });
      return { requestId, kind, fromAccountId, bankCode, accountNumber, value, narration };
    }
    if (kind === 'bill') {
      const id = (v, field, label) => text(v, field, { min: 1, max: 60, label });
      const value = amount(body?.amount, 'amount');
      const customerId = String(body?.customerId ?? '').replace(/\s+/g, '');
      if (!/^[0-9A-Za-z-]{6,20}$/.test(customerId)) throw invalid('Enter the number to pay for.', 'customerId');
      const phone = body?.phone ? String(body.phone).replace(/\D/g, '').slice(0, 11) : null;
      return { requestId, kind, fromAccountId, category: id(body?.category, 'category', 'the category'), billerId: id(body?.billerId, 'billerId', 'who to pay'), itemId: id(body?.itemId, 'itemId', 'what to buy'), customerId, phone, value };
    }
    const toAccountId = positiveId(body?.toAccountId, 'toAccountId');
    const toKind = kind === 'beneficiary' ? 'savings' : body?.toKind === 'loan' ? 'loan' : 'savings';
    const value = amount(body?.amount, 'amount');
    const narration = text(body?.narration ?? '', 'narration', { max: 100, label: 'the description' });
    return { requestId, kind, fromAccountId, toAccountId, toKind, value, narration };
  }

  /** Fingerprint of a transfer's details: a biometric approval is only good for the exact transfer it was asked for. */
  const transferDigest = (t) => createHash('sha256').update(JSON.stringify(t)).digest('base64url');

  route('POST', '/api/transfers/challenge', ({ session, body }) => {
    const transfer = parseTransfer(body);
    if (!store.pinStatus(session.username).set) throw new ClientError(403, 'Set up your transfer PIN first.', { code: 'PIN_REQUIRED' });
    const keys = store.passkeys(session.username);
    if (!keys.length) throw new ClientError(409, 'No device is set up for fingerprint or face approval. Use your PIN.', { code: 'NO_BIOMETRICS' });
    const challenge = randomToken();
    session.transferChallenge = { challenge, digest: transferDigest(transfer), expiresAt: now().getTime() + LIMITS.challengeMs };
    return {
      challenge,
      rpId: webauthn.rpId,
      allowCredentials: keys.map((k) => ({ type: 'public-key', id: k.id })),
      userVerification: 'required',
      timeout: LIMITS.challengeMs
    };
  });

  /** What the compliance checks need beyond the payment itself: the selfie check, and when this customer was activated. */
  const proofOf = (session, body) => ({
    livenessId: typeof body?.authorisation?.livenessId === 'string' ? body.authorisation.livenessId.slice(0, 40) : null,
    activatedAt: store.activatedAt(session.username)
  });

  /** Approves one transfer with the PIN or a biometric, or throws. Returns how it was approved. */
  async function authorise(session, transfer, approval) {
    if (!store.pinStatus(session.username).set) throw new ClientError(403, 'Set up your transfer PIN first.', { code: 'PIN_REQUIRED' });
    if (approval?.method === 'biometric') {
      const pending = session.transferChallenge;
      session.transferChallenge = null; // one try per prompt
      const retry = (why) => {
        log(`biometric approval refused user=${session.username}: ${why}`);
        return new ClientError(422, "We couldn't confirm it was you. Try again, or use your PIN.", { code: 'BIOMETRIC_RETRY' });
      };
      if (!pending || pending.expiresAt < now().getTime()) throw retry('no challenge or expired');
      if (pending.digest !== transferDigest(transfer)) throw retry('transfer details changed');
      const credential = approval.credential;
      const key = typeof credential?.id === 'string' ? store.passkey(session.username, credential.id) : null;
      if (!key) throw retry('unknown device');
      try {
        const { signCount } = verifyAssertion(credential, { challenge: pending.challenge, ...webauthn, ...key });
        store.passkeyUsed(session.username, key.id, signCount);
      } catch (error) {
        if (error instanceof WebAuthnError) throw retry(error.message);
        throw error;
      }
      return 'biometric';
    }
    await pinCheck(session, typeof approval?.pin === 'string' ? approval.pin : '');
    return 'pin';
  }

  route('POST', '/api/transfers', async ({ session, body }) => {
    const transfer = parseTransfer(body);
    const { requestId, kind, fromAccountId, toAccountId, toKind, value, narration } = transfer;

    // The same reference sent twice (a double click, a retry after a dropped connection) moves money once.
    // A reference that already went through returns its receipt without asking for the PIN again.
    let mine = receipts.get(session.id);
    if (!mine) receipts.set(session.id, (mine = new Map()));
    if (mine.has(requestId)) return await mine.get(requestId);

    const work = (async () => {
      const method = await authorise(session, transfer, body?.authorisation);
      const { from, ownTargets, payees } = await transferOptions(session);
      const source = from.find(({ account }) => account.id === fromAccountId);
      if (!source) throw invalid('Choose one of your active savings accounts to pay from.', 'fromAccountId');
      let target;
      let toLabel;
      if (kind === 'own') {
        target = ownTargets.find(({ account }) => account.id === toAccountId && account.kind === toKind);
        if (!target) throw invalid('Choose one of your own accounts to pay into.', 'toAccountId');
        if (toKind === 'savings' && target.account.id === source.account.id) {
          throw invalid('Choose a different account to pay into.', 'toAccountId');
        }
        toLabel = { name: target.account.product, accountNo: target.account.accountNo };
      } else {
        const payee = payees.find(({ option }) => option.accountId === toAccountId);
        if (!payee) throw invalid('Choose one of your saved beneficiaries.', 'toAccountId');
        target = { option: payee.option };
        toLabel = { name: payee.beneficiary.name, accountNo: payee.option.accountNo, holder: payee.option.clientName };
      }
      const s = source.option;
      const t = target.option;
      // KYC-tier limits (per transfer and per day), new-beneficiary cooling-off and restrictions.
      const verdict = compliance
        ? await compliance.assess({ clientId: session.clientId, kind, amount: Number(value), toClientId: t.clientId, toAccountId: t.accountId, actor: session.loginName ?? session.username, ...proofOf(session, body) })
        : { decision: 'allow', assessmentId: null };
      if (verdict.decision !== 'allow') {
        throw new ClientError(verdict.decision === 'hold' ? 409 : 422, verdict.message, { code: verdict.code ?? 'NOT_ALLOWED' });
      }
      let result;
      try {
        result = await fineract.post(
        kind === 'beneficiary' ? 'self/accounttransfers?type=tpt' : 'self/accounttransfers',
        {
          fromOfficeId: s.officeId,
          fromClientId: s.clientId,
          fromAccountType: 2,
          fromAccountId: s.accountId,
          toOfficeId: t.officeId,
          toClientId: t.clientId,
          toAccountType: t.accountType.id,
          toAccountId: t.accountId,
          dateFormat: DATE_FORMAT,
          locale: 'en',
          transferDate: fineractToday(now()),
          transferAmount: value,
          transferDescription: narration || (kind === 'own' ? 'Own account transfer' : 'Transfer')
        },
        { ...self(session), idempotencyKey: requestId }
        );
      } catch (error) {
        if (verdict.assessmentId) compliance.release(verdict.assessmentId).catch(() => {});
        throw error;
      }
      if (verdict.assessmentId) {
        compliance.confirm(verdict.assessmentId, { reference: String(result?.resourceId ?? requestId) }).catch((error) => log(`limit confirm failed: ${error.message}`));
      }
      log(`transfer ok user=${session.username} kind=${kind} approved=${method}`);
      store.record(session.username, 'transfer_approved', `${method} ${requestId}`);
      return {
        reference: String(result?.resourceId ?? result?.savingsId ?? requestId.slice(0, 8)).padStart(6, '0'),
        date: lagosIsoToday(now()),
        amount: Number(value),
        currency: source.account.currency,
        narration,
        from: { name: source.account.product, accountNo: source.account.accountNo },
        to: toLabel,
        toKind
      };
    })();
    mine.set(requestId, work);
    try {
      const receipt = await work;
      mine.set(requestId, Promise.resolve(receipt));
      if (mine.size > 50) mine.delete(mine.keys().next().value);
      return receipt;
    } catch (error) {
      mine.delete(requestId);
      throw error;
    }
  });

  registerChannels({ compliance, proofOf, pinCheck, route, hub, authorise, parseTransfer, invalid, ClientError, store, log });

  // -------- beneficiaries

  const beneficiaryView = (b) => ({
    id: b.id,
    name: b.name,
    accountNo: b.accountNumber,
    holder: b.clientName,
    branch: b.officeName,
    transferLimit: b.transferLimit ?? null
  });

  route('GET', '/api/beneficiaries', async ({ session }) => {
    const [list, client] = await Promise.all([
      fineract.get('self/beneficiaries/tpt', self(session)),
      fineract.get(clientPath(session), self(session)).catch(() => null)
    ]);
    return { beneficiaries: (Array.isArray(list) ? list : []).map(beneficiaryView), defaultBranch: client?.officeName ?? '' };
  });

  const limitOf = (value) => Number(amount(value, 'transferLimit', { max: 1e9 }));

  route('POST', '/api/beneficiaries', async ({ session, body }) => {
    const name = text(body?.name, 'name', { min: 1, max: 50, label: 'a name for this beneficiary' });
    const accountNumber = String(body?.accountNo ?? '').trim();
    if (!/^\d{1,20}$/.test(accountNumber)) throw invalid('Enter the account number using digits only.', 'accountNo');
    const officeName = text(body?.branch, 'branch', { min: 1, max: 100, label: 'the branch' });
    const transferLimit = limitOf(body?.transferLimit);
    const result = await fineract.post(
      'self/beneficiaries/tpt',
      { locale: 'en', name, officeName, accountNumber, accountType: 2, transferLimit },
      self(session)
    );
    return { id: result?.resourceId ?? null };
  });

  route('PUT', '/api/beneficiaries/:id', async ({ session, params, body }) => {
    const id = positiveId(params.id, 'id');
    const name = text(body?.name, 'name', { min: 1, max: 50, label: 'a name for this beneficiary' });
    const transferLimit = limitOf(body?.transferLimit);
    await fineract.put(`self/beneficiaries/tpt/${id}`, { name, transferLimit }, self(session));
    return { id };
  });

  route('DELETE', '/api/beneficiaries/:id', async ({ session, params }) => {
    const id = positiveId(params.id, 'id');
    await fineract.delete(`self/beneficiaries/tpt/${id}`, self(session));
    return { id };
  });

  // -------- loans

  const productView = (p) => ({
    id: p.id,
    name: p.name,
    description: p.description ?? '',
    currency: p.currency?.code ?? 'NGN',
    principal: { min: p.minPrincipal ?? p.principal, default: p.principal, max: p.maxPrincipal ?? p.principal },
    repayments: {
      min: p.minNumberOfRepayments ?? p.numberOfRepayments,
      default: p.numberOfRepayments,
      max: p.maxNumberOfRepayments ?? p.numberOfRepayments
    },
    repaymentEvery: p.repaymentEvery,
    frequency: p.repaymentFrequencyType?.value ?? '',
    interestRatePerPeriod: p.interestRatePerPeriod,
    interestPeriod: p.interestRateFrequencyType?.value ?? '',
    annualInterestRate: p.annualInterestRate ?? null
  });

  route('GET', '/api/loan-products', async ({ session }) => {
    const list = await fineract.get(`self/loanproducts?clientId=${session.clientId}`, self(session));
    return { products: (Array.isArray(list) ? list : []).filter((p) => !p.status || p.status === 'loanProduct.active').map(productView) };
  });

  async function loanApplication(session, body) {
    const productId = positiveId(body?.productId, 'productId');
    const list = await fineract.get(`self/loanproducts?clientId=${session.clientId}`, self(session));
    const product = (Array.isArray(list) ? list : []).map(productView).find((p) => p.id === productId);
    if (!product) throw invalid('Choose one of the loan products on offer.', 'productId');
    const principal = Number(amount(body?.principal, 'principal'));
    if (principal < product.principal.min || principal > product.principal.max) {
      throw invalid(`Choose an amount between ${product.principal.min.toLocaleString('en-NG')} and ${product.principal.max.toLocaleString('en-NG')}.`, 'principal');
    }
    const repayments = Number(body?.repayments);
    if (!Number.isInteger(repayments) || repayments < product.repayments.min || repayments > product.repayments.max) {
      throw invalid(`Choose between ${product.repayments.min} and ${product.repayments.max} repayments.`, 'repayments');
    }
    const t = await fineract.get(
      `self/loans/template?templateType=individual&clientId=${session.clientId}&productId=${productId}`,
      self(session)
    );
    const today = fineractToday(now());
    const application = {
      clientId: session.clientId,
      productId,
      principal: principal.toFixed(2),
      loanTermFrequency: repayments * (t.repaymentEvery ?? 1),
      loanTermFrequencyType: t.termPeriodFrequencyType?.id ?? t.repaymentFrequencyType?.id,
      numberOfRepayments: repayments,
      repaymentEvery: t.repaymentEvery ?? 1,
      repaymentFrequencyType: t.repaymentFrequencyType?.id,
      interestRatePerPeriod: t.interestRatePerPeriod,
      amortizationType: t.amortizationType?.id,
      interestType: t.interestType?.id,
      interestCalculationPeriodType: t.interestCalculationPeriodType?.id,
      transactionProcessingStrategyCode: t.transactionProcessingStrategyCode,
      expectedDisbursementDate: today,
      submittedOnDate: today,
      loanType: 'individual',
      locale: 'en',
      dateFormat: DATE_FORMAT
    };
    return { application, product };
  }

  route('POST', '/api/loans/preview', async ({ session, body }) => {
    const { application, product } = await loanApplication(session, body);
    const schedule = await fineract.post('self/loans?command=calculateLoanSchedule', application, self(session));
    const periods = (schedule?.periods ?? []).filter((p) => p.period);
    return {
      currency: product.currency,
      principal: Number(application.principal),
      interest: money(schedule?.totalInterestCharged),
      total: money(schedule?.totalRepaymentExpected),
      periods: periods.map((p) => ({ number: p.period, dueDate: isoDate(p.dueDate), total: money(p.totalDueForPeriod) }))
    };
  });

  route('POST', '/api/loans', async ({ session, body }) => {
    const { application } = await loanApplication(session, body);
    // The credit check comes first, so a loan the bank would refuse is never put on file.
    let credit = null;
    if (hub) {
      if (body?.creditConsent !== true) throw invalid('Please agree to a credit bureau check.', 'creditConsent');
      const monthlyIncome = Number(amount(body?.monthlyIncome, 'monthlyIncome'));
      const schedule = await fineract.post('self/loans?command=calculateLoanSchedule', application, self(session));
      const total = Number(schedule?.totalRepaymentExpected ?? 0);
      const perMonth = { 0: 365 / 12, 1: 52 / 12, 2: 1, 3: 1 / 12 }[application.loanTermFrequencyType] ?? 1;
      const months = Math.max(1, Math.round(application.loanTermFrequency / perMonth));
      credit = await hub.creditCheck(session.clientId, { principal: Number(application.principal), months, instalment: total / months, monthlyIncome, consent: true, actor: session.loginName ?? session.username });
      if (credit.decision === 'decline') {
        log(`loan application declined user=${session.username}`);
        return { loanId: null, decision: 'decline', reasons: credit.reasons };
      }
    }
    const result = await fineract.post('self/loans', application, self(session));
    const loanId = result?.loanId ?? result?.resourceId ?? null;
    if (credit && loanId) await hub.creditAttach(session.clientId, { decisionId: credit.id, loanId }).catch((error) => log(`credit decision not attached to loan ${loanId}: ${error.message}`));
    log(`loan application ok user=${session.username}`);
    return { loanId, decision: credit?.decision ?? 'refer', reasons: credit?.reasons ?? [] };
  });

  // -------- profile

  route('GET', '/api/profile', async ({ session }) => {
    const c = await fineract.get(clientPath(session), self(session));
    return {
      name: c?.displayName,
      username: session.username,
      customerNo: c?.accountNo,
      mobile: c?.mobileNo ?? null,
      email: c?.emailAddress || session.email || null,
      branch: c?.officeName,
      memberSince: isoDate(c?.activationDate)
    };
  });

  // ---------------------------------------------------------------- dispatch

  // Over HTTPS the names carry the browser-enforced prefixes, so another host on the domain cannot plant a cookie.
  const cookieName = (name) => (!secureCookie ? name : name === COOKIE ? `__Host-${name}` : `__Secure-${name}`);

  function setCookie(res, name, value, { maxAge, sameSite = 'Strict', path = '/' }) {
    const parts = [`${cookieName(name)}=${value}`, `Path=${path}`, 'HttpOnly', `SameSite=${sameSite}`, `Max-Age=${maxAge}`];
    if (secureCookie) parts.push('Secure');
    res.appendHeader('Set-Cookie', parts.join('; '));
  }

  function clientIp(req) {
    if (trustProxy) {
      // The last entry is the one our own proxy wrote; anything before it is whatever the visitor claimed.
      const forwarded = String(req.headers['x-forwarded-for'] ?? '').split(',').at(-1).trim();
      if (forwarded) return forwarded;
    }
    return req.socket.remoteAddress ?? 'unknown';
  }

  function readBody(req, limit = 16 * 1024) {
    return new Promise((resolve, reject) => {
      const chunks = [];
      let size = 0;
      req.on('data', (chunk) => {
        size += chunk.length;
        if (size > limit) {
          reject(new ClientError(413, 'That request is too large.'));
          req.destroy();
          return;
        }
        chunks.push(chunk);
      });
      req.on('end', () => {
        const raw = Buffer.concat(chunks).toString('utf8');
        if (!raw) return resolve({});
        try {
          resolve(JSON.parse(raw));
        } catch {
          reject(new ClientError(400, 'That request could not be read.'));
        }
      });
      req.on('error', reject);
    });
  }

  function send(res, status, payload) {
    const body = JSON.stringify(payload);
    res.writeHead(status, {
      'Content-Type': 'application/json; charset=utf-8',
      'Cache-Control': 'no-store',
      'Content-Length': Buffer.byteLength(body)
    });
    res.end(body);
  }

  function cookieValue(req, wanted) {
    const header = String(req.headers.cookie ?? '');
    for (const part of header.split(';')) {
      const [name, ...rest] = part.trim().split('=');
      if (name === cookieName(wanted)) return rest.join('=');
    }
    return null;
  }

  /** Writes rules a cross-site page cannot meet: our own origin, JSON, and a custom header. */
  function crossSiteProblem(req) {
    if (req.method === 'GET' || req.method === 'HEAD') return null;
    if (req.headers['sec-fetch-site'] === 'cross-site') return 'Cross-site request refused.';
    if (req.headers['x-requested-with'] !== 'xmylo') return 'Missing request header.';
    const origin = req.headers.origin;
    if (origin) {
      let host;
      try {
        host = new URL(origin).host;
      } catch {
        return 'Bad origin.';
      }
      const expected = (trustProxy && req.headers['x-forwarded-host']) || req.headers.host;
      if (host !== expected) return 'Cross-site request refused.';
    }
    if (req.method !== 'DELETE' && !String(req.headers['content-type'] ?? '').startsWith('application/json')) {
      return 'Requests must be JSON.';
    }
    return null;
  }

  /** Returns true when the request was an API call (handled), false to let the caller serve files. */
  async function handle(req, res, pathname) {
    if (!pathname.startsWith('/api/')) return false;
    const started = Date.now();
    let status = 500;
    try {
      const ip = clientIp(req);
      limiter.address(ip, pathname);
      const match = routes
        .map((r) => ({ r, m: r.regex.exec(pathname) }))
        .filter(({ m }) => m);
      if (!match.length) throw new ClientError(404, 'Not found.');
      const found = match.find(({ r }) => r.method === req.method);
      if (!found) {
        res.setHeader('Allow', match.map(({ r }) => r.method).join(', '));
        throw new ClientError(405, 'Method not allowed.');
      }
      const problem = crossSiteProblem(req);
      if (problem) throw new ClientError(403, problem);
      const { r, m } = found;
      let params;
      try {
        params = Object.fromEntries(r.keys.map((k, i) => [k, decodeURIComponent(m[i + 1])]));
      } catch {
        throw new ClientError(400, 'That address could not be read.');
      }
      let session = null;
      if (r.auth) {
        session = sessions.touch(cookieValue(req, COOKIE));
        if (!session) {
          setCookie(res, COOKIE, '', { maxAge: 0 });
          throw new ClientError(401, 'Please sign in.', { code: 'SIGNED_OUT' });
        }
        limiter.session(session.id, req.method, pathname);
      }
      const body = req.method === 'POST' || req.method === 'PUT' ? await readBody(req, r.maxBody) : undefined;
      const query = new URL(req.url ?? '/', 'http://localhost').searchParams;
      try {
        const result = await r.handler({ req, res, body, params, query, session, ip });
        if (result instanceof Redirect) {
          status = 303;
          res.writeHead(status, { Location: result.location, 'Cache-Control': 'no-store' });
          res.end();
          return true;
        }
        status = 200;
        send(res, status, result ?? {});
      } catch (error) {
        // Keycloak ended the sign-in (signed out elsewhere, timed out, disabled) or Fineract no longer accepts the token.
        if (session && (error instanceof SessionEnded || (error instanceof UpstreamError && error.status === 401))) {
          sessions.destroy(session.id);
          receipts.delete(session.id);
          setCookie(res, COOKIE, '', { maxAge: 0 });
          throw new ClientError(401, 'Your session has ended. Please sign in again.', { code: 'SIGNED_OUT' });
        }
        throw error;
      }
    } catch (error) {
      if (error instanceof ClientError) {
        status = error.status;
        send(res, status, { error: { message: error.message, ...error.extra } });
      } else if (error instanceof ServiceError) {
        status = error.status;
        if (status >= 500) log(`service unavailable: ${error.extra?.cause ?? error.message}`);
        const { cause: _cause, ...extra } = error.extra ?? {};
        send(res, status, { error: { message: error.message, ...extra } });
      } else if (error instanceof UpstreamError) {
        if (error.status === 404) {
          status = 404;
          send(res, status, { error: { message: "We couldn't find that." } });
        } else if (error.status === 400 || error.status === 403 || error.status === 409) {
          // Fineract reports broken business rules (not enough money, over a limit) as 403.
          status = error.status === 403 && !upstreamCode(error.body) ? 403 : 422;
          send(res, status, {
            error: {
              message: status === 403 ? 'You are not allowed to do this.' : friendly(error.body, 'The bank could not complete this request.')
            }
          });
        } else {
          status = 502;
          log(`upstream error ${error.status} ${upstreamCode(error.body)}`);
          send(res, status, { error: { message: 'The bank could not complete this request. Please try again shortly.' } });
        }
      } else if (error instanceof IdentityUnavailable) {
        status = 503;
        log(`keycloak unavailable: ${error.message}`);
        send(res, status, { error: { message: 'Sign-in is not available right now. Please try again shortly.' } });
      } else if (error instanceof UpstreamUnavailable) {
        status = 503;
        log(`upstream unavailable: ${error.message}`);
        send(res, status, { error: { message: 'The bank is not reachable right now. Please try again shortly.' } });
      } else {
        status = 500;
        log(`error: ${error?.stack ?? error}`);
        send(res, status, { error: { message: 'Something went wrong on our side. Please try again.' } });
      }
    } finally {
      log(`${req.method} ${pathname} ${status} ${Date.now() - started}ms`);
    }
    return true;
  }
  handle.close = () => clearInterval(sweeper);
  return handle;
}
