// Chooses a rail for each transfer. Rails are tried in the configured order; the next one is used only when
// a rail clearly did not take the money (connection refused, or it refused for a reason of its own such as
// an empty float). An unknown outcome is never sent again elsewhere: it is queried on the same rail.
// A rail that keeps failing is rested for a couple of minutes (circuit breaker).
import { BANKS, findBank } from './banks.mjs';

/** Circuit breaker shared by the transfer and bill routers: a provider that keeps failing is rested. */
export function createHealth(providers, { log = () => {}, now = () => Date.now(), failuresToRest = 3, restMs = 120_000 } = {}) {
  const health = new Map(providers.map((r) => [r.name, { fails: 0, until: 0 }]));
  return {
    ok: (r) => health.set(r.name, { fails: 0, until: 0 }),
    failed(r, why) {
      const h = health.get(r.name);
      h.fails++;
      if (h.fails >= failuresToRest) {
        h.until = now() + restMs;
        log(`${r.name} rested for ${Math.round(restMs / 1000)}s after ${h.fails} failures (${why})`);
      }
    },
    resting: (r) => health.get(r.name).until > now(),
    /** Working providers first, in the bank's order; resting ones stay as a last resort, so nobody is refused while one might work. */
    usable: () => [...providers.filter((r) => health.get(r.name).until <= now()), ...providers.filter((r) => health.get(r.name).until > now())]
  };
}

export function createRouter({ rails, log = () => {}, now = () => Date.now(), failuresToRest = 3, restMs = 120_000, banksTtlMs = 6 * 3_600_000 }) {
  if (!rails.length) throw new Error('No transfer rail is configured.');
  const { ok, failed, resting, usable } = createHealth(rails, { log, now, failuresToRest, restMs });
  let bankCache = { at: 0, list: null };

  return {
    rails: () => rails.map((r) => ({ name: r.name, label: r.label, mode: r.mode, resting: resting(r) })),
    rail: (name) => rails.find((r) => r.name === name) ?? null,

    /** Banks customers can send to: the known banks, plus any others the first answering rail lists. */
    async banks() {
      if (bankCache.list && now() - bankCache.at < banksTtlMs) return bankCache.list;
      const list = new Map(BANKS.map((b) => [b.cbn, { code: b.cbn, name: b.name }]));
      for (const rail of usable()) {
        if (rail.mode === 'simulator') break;
        try {
          for (const b of await rail.banks()) {
            const known = findBank(b.code, b.name);
            if (!known && !list.has(b.code)) list.set(b.code, { code: b.code, name: b.name, rail: rail.name });
          }
          ok(rail);
          break;
        } catch (error) {
          failed(rail, error.message);
        }
      }
      bankCache = { at: now(), list: [...list.values()].sort((a, b) => a.name.localeCompare(b.name)) };
      return bankCache.list;
    },

    /** Who owns an account at another bank. A "not found" from one rail is the answer; errors try the next. */
    async nameEnquiry({ bankCode, accountNumber }) {
      const only = (await this.banks()).find((b) => b.code === bankCode)?.rail;
      let last = null;
      for (const rail of usable().filter((r) => !only || r.name === only)) {
        try {
          const answer = await rail.nameEnquiry({ bankCode, accountNumber });
          ok(rail);
          return { ...answer, rail: rail.name };
        } catch (error) {
          last = error;
          failed(rail, error.message);
        }
      }
      throw new Error(`Name enquiry is not available right now${last ? ` (${last.message})` : ''}.`);
    },

    /**
     * Sends one transfer, moving to the next rail whenever one clearly did not send it, until a rail takes it.
     * before(name) is awaited ahead of each attempt, so the caller has it on record before money can move.
     * tried: rails already used for this payment; they are never used again for it.
     */
    async send(p, { before = async () => {}, tried = [] } = {}) {
      const only = (await this.banks()).find((b) => b.code === p.bankCode)?.rail;
      const attempts = [];
      for (const rail of usable().filter((r) => (!only || r.name === only) && !tried.includes(r.name))) {
        await before(rail.name);
        let answer;
        try {
          answer = await rail.send(p);
        } catch (error) {
          answer = { state: 'pending', unsure: true, providerRef: null, message: `Unexpected error from ${rail.name}: ${error.message}` };
        }
        attempts.push({ rail: rail.name, state: answer.state, message: answer.message ?? null });
        if (answer.state === 'failed' && answer.retryElsewhere) {
          failed(rail, answer.message);
          continue;
        }
        // A rail that leaves us guessing is as unhealthy as one that refuses: rest it, so the next customers go elsewhere.
        if (answer.unsure) failed(rail, answer.message);
        else if (answer.state !== 'failed') ok(rail);
        return { ...answer, rail: rail.name, attempts };
      }
      return { state: 'failed', rail: null, attempts, message: attempts.at(-1)?.message ?? 'No payment rail is available right now.' };
    },

    async status(railName, p) {
      const rail = rails.find((r) => r.name === railName);
      if (!rail) return { state: 'not_found', message: `Rail ${railName} is no longer configured.` };
      return rail.status(p);
    }
  };
}
