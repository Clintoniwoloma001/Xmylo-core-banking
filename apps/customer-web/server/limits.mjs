// Request limits, in memory: a flood, a password-less guessing run or a script that walks account numbers is
// slowed down long before it reaches Fineract or a paid provider.
//
// Limits by address are generous, because many customers of one mobile network share an address; limits by
// session are tight, because one person does not need more.
import { ClientError } from './errors.mjs';

const MINUTE = 60_000;
export const DEFAULT_LIMITS = {
  ip: 1500, // everything from one address
  open: 40, // account opening and sign-in starts from one address
  session: 300, // everything in one session
  sensitive: 20 // things that move money, cost money or reveal a name, per session
};
const SENSITIVE = /^\/api\/(transfers|payments|instructions|name-enquiry|bills\/validate|pin|liveness|loans|children|controls|beneficiaries|biometrics)(\/|$)/;

export function createLimiter({ limits = {}, now = () => Date.now(), maxKeys = 50_000, log = () => {} } = {}) {
  const max = { ...DEFAULT_LIMITS, ...limits };
  let start = now();
  let counts = new Map();
  function hit(kind, key) {
    if (now() - start >= MINUTE) {
      start = now();
      counts = new Map();
    }
    const id = `${kind}:${key}`;
    const n = (counts.get(id) ?? 0) + 1;
    // A full table keeps counting the addresses it knows and refuses to grow.
    if (n > 1 || counts.size < maxKeys) counts.set(id, n);
    if (n > max[kind]) {
      if (n === max[kind] + 1) log(`rate limit reached: ${kind}${kind === 'session' || kind === 'sensitive' ? '' : ` ${key}`}`);
      throw new ClientError(429, 'Too many requests. Please wait a minute and try again.', { code: 'SLOW_DOWN' });
    }
  }
  return {
    address(ip, pathname) {
      hit('ip', ip);
      if (/^\/api\/(open|auth)\//.test(pathname)) hit('open', ip);
    },
    session(id, method, pathname) {
      hit('session', id);
      if (method !== 'GET' && SENSITIVE.test(pathname)) hit('sensitive', id);
    }
  };
}
