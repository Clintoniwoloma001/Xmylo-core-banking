// Several providers behind one: each kind of question goes to the providers that can answer it, in the bank's
// order. A provider that is down, out of money, refused or misconfigured is passed over and the next one is
// asked. An actual answer ("no such BVN", "not a match") is final: it is never shopped around.
import { ProviderError } from './providers.mjs';

const DUTIES = { identity: ['verifyBvn', 'verifyNin'], screening: ['screen'], liveness: ['liveness'], face: ['matchFace'] };

/**
 * @param {{ identity: object[], screening: object[], liveness?: object[], face?: object[], log?: (l: string) => void, now?: () => number, restMs?: number }} options
 */
export function createChain({ identity, screening, liveness = [], face = [], log = () => {}, now = () => Date.now(), restMs = 60_000 }) {
  const lists = { identity, screening, liveness, face };
  for (const [duty, methods] of Object.entries(DUTIES)) {
    for (const p of lists[duty]) for (const m of methods) if (typeof p[m] !== 'function') throw new Error(`${p.name} cannot be used for ${duty}.`);
  }
  if (!identity.length || !screening.length) throw new Error('At least one identity and one screening provider are needed.');
  const health = new Map(); // `${duty}:${name}` -> { ok, failed, lastError, lastErrorAt, restUntil }
  const stat = (duty, p) => {
    const key = `${duty}:${p.name}`;
    if (!health.has(key)) health.set(key, { duty, provider: p.name, mode: p.mode, ok: 0, failed: 0, lastError: null, lastErrorAt: null, lastOkAt: null, restUntil: 0 });
    return health.get(key);
  };
  for (const duty of Object.keys(DUTIES)) lists[duty].forEach((p) => stat(duty, p));

  async function ask(duty, method, args) {
    const all = lists[duty];
    if (!all.length) throw new ProviderError(`No provider is set up for ${duty} checks.`, { code: 'not_configured' });
    const rested = all.filter((p) => stat(duty, p).restUntil <= now());
    let last = null;
    for (const p of rested.length ? rested : all) {
      const s = stat(duty, p);
      try {
        const answer = await p[method](...args);
        s.ok++;
        s.lastOkAt = now();
        return { ...answer, provider: p.name };
      } catch (error) {
        if (!(error instanceof ProviderError)) throw error;
        last = error;
        // Missing names is about this question, not the provider's health.
        if (error.code !== 'needs_name') {
          s.failed++;
          s.lastError = error.message;
          s.lastErrorAt = now();
          if (all.length > 1) s.restUntil = now() + restMs;
          log(`${duty} check: ${p.name} failed (${error.message})${all.length > 1 ? '; trying the next provider' : ''}`);
        }
      }
    }
    throw last;
  }

  const names = [...new Set([...screening, ...identity].map((p) => p.name))];
  const modes = [...new Set([...screening, ...identity].map((p) => p.mode))];
  return {
    name: names.join(' + '),
    mode: modes.includes('live') ? 'live' : modes.every((m) => m === 'simulator') ? 'simulator' : 'sandbox',
    verifyBvn: (...a) => ask('identity', 'verifyBvn', a),
    verifyNin: (...a) => ask('identity', 'verifyNin', a),
    screen: (...a) => ask('screening', 'screen', a),
    liveness: liveness.length ? (...a) => ask('liveness', 'liveness', a) : null,
    matchFace: face.length ? (...a) => ask('face', 'matchFace', a) : null,
    health: () => [...health.values()].map((h) => ({ ...h, resting: h.restUntil > now() }))
  };
}
