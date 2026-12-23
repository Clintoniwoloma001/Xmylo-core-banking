// Bill payments across several providers, in the bank's order. The catalog comes from the first provider that
// answers. When a provider clearly did not take the payment, the same product is looked for at the next one and
// paid there. An unknown outcome is never paid again elsewhere: it is queried where it was sent.
import { createHealth } from './router.mjs';

const SEP = '~';
/** "MTN VTU" / "MTN Nigeria airtime" -> "mtn", so the same network is recognised at each provider. */
const plain = (name) => String(name ?? '').toLowerCase().replace(/\([^)]*\)/g, ' ').replace(/[^a-z0-9.]+/g, ' ').replace(/\b(airtime|vtu|nigeria|ng|topup|top up|data|bundles?|payment|electricity|electric|disco|the|subscription)\b/g, ' ').replace(/\s+/g, ' ').trim();

export function createBillsRouter({ providers, log = () => {}, now = () => Date.now() }) {
  if (!providers.length) throw new Error('No bill provider is configured.');
  const health = createHealth(providers, { log, now });
  const split = (id) => {
    const text = String(id ?? '');
    const at = text.indexOf(SEP);
    const provider = at > 0 ? providers.find((p) => p.name === text.slice(0, at)) : null;
    return provider ? { provider, id: text.slice(at + 1) } : { provider: providers[0], id: text };
  };
  const tag = (provider, b) => ({ ...b, id: `${provider.name}${SEP}${b.id}` });
  async function firstAnswer(work) {
    let last;
    for (const provider of health.usable()) {
      try {
        const answer = await work(provider);
        health.ok(provider);
        return answer;
      } catch (error) {
        last = error;
        health.failed(provider, error.message);
      }
    }
    throw last;
  }

  /** The same product at another provider: same category and name, and the same price (or a free amount). */
  async function equivalent(provider, p) {
    const biller = (await provider.billers(p.category)).find((b) => plain(b.name) && plain(b.name) === plain(p.billerName));
    if (!biller) return null;
    const items = await provider.items(biller.id);
    const item = items.find((i) => i.amount === null && p.openAmount) ?? items.find((i) => i.amount === p.amount && plain(i.name) === plain(p.itemName));
    return item ? { billerId: biller.id, itemId: item.id } : null;
  }

  return {
    name: 'bills',
    label: providers.map((p) => p.label).join(', then '),
    mode: providers.some((p) => p.mode === 'simulator') ? 'simulator' : 'live',
    names: providers.map((p) => p.name),
    labelOf: (name) => providers.find((p) => p.name === name)?.label ?? null,
    categories: () => firstAnswer((p) => p.categories()),
    billers: (category) => firstAnswer(async (p) => (await p.billers(category)).map((b) => tag(p, b))),
    async items(billerId) {
      const { provider, id } = split(billerId);
      return provider.items(id);
    },
    async validate(q) {
      const { provider, id } = split(q.billerId);
      return provider.validate({ ...q, billerId: id });
    },
    /** p also has category, billerName, itemName and openAmount. before(name) is awaited ahead of each attempt. */
    async pay(p, { before = async () => {}, tried = [] } = {}) {
      const home = split(p.billerId);
      const attempts = [];
      const order = [home.provider, ...providers.filter((x) => x !== home.provider)].filter((x) => !tried.includes(x.name));
      for (const provider of order) {
        let ids = { billerId: home.id, itemId: p.itemId };
        if (provider !== home.provider) {
          ids = await equivalent(provider, p).catch(() => null);
          if (!ids) {
            attempts.push({ rail: provider.name, state: 'skipped', message: 'Does not offer this product.' });
            continue;
          }
        }
        await before(provider.name);
        let answer;
        try {
          answer = await provider.pay({ ...p, ...ids });
        } catch (error) {
          answer = { state: 'pending', unsure: true, message: error.message };
        }
        attempts.push({ rail: provider.name, state: answer.state, message: answer.message ?? null });
        if (answer.state === 'failed' && answer.retryElsewhere) {
          health.failed(provider, answer.message);
          continue;
        }
        if (answer.unsure) health.failed(provider, answer.message);
        else if (answer.state !== 'failed') health.ok(provider);
        return { ...answer, rail: provider.name, attempts };
      }
      return { state: 'failed', rail: null, attempts, message: attempts.filter((a) => a.state === 'failed').at(-1)?.message ?? 'No bill provider can take this payment right now.' };
    },
    async status(name, q) {
      const provider = providers.find((p) => p.name === name);
      return provider ? provider.status(q) : { state: 'pending', message: `${name} is no longer configured.` };
    }
  };
}
