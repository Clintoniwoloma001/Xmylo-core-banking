// More identity, screening and face-check providers for Nigeria: QoreID and Dojah.
//
// Endpoints and field names are from each provider's published docs (docs.qoreid.com, docs.dojah.io), read in
// December 2026. What the docs do not say is noted here; test each one with the provider's sandbox keys
// before going live.
import { ProviderError, identityRecord, num, str } from './providers.mjs';

const rawBase64 = (image) => String(image ?? '').replace(/^data:[^,]*,/, '');

/** JSON calls with the same error meanings for every provider: retryable errors let the next provider answer. */
function client(name, fetchImpl, timeoutMs) {
  return async function call(url, { method = 'GET', headers = {}, body } = {}) {
    let res;
    let data = null;
    try {
      res = await fetchImpl(url, {
        method,
        headers: { Accept: 'application/json', ...(body ? { 'Content-Type': 'application/json' } : {}), ...headers },
        body: body ? JSON.stringify(body) : undefined,
        signal: AbortSignal.timeout(timeoutMs)
      });
      data = await res.json().catch(() => null);
    } catch (error) {
      throw new ProviderError(`${name} did not answer (${error?.name === 'TimeoutError' ? 'timed out' : error?.message}).`, { retryable: true, code: 'network' });
    }
    const why = str(data?.message ?? data?.error) ?? 'no detail given';
    if (res.status === 401) throw new ProviderError(`${name} refused the credentials.`, { code: 'auth' });
    if (res.status === 402) throw new ProviderError(`The ${name} wallet is empty.`, { code: 'wallet' });
    if (res.status === 403) throw new ProviderError(`${name} refused the request: ${why}`, { code: 'forbidden' });
    if (res.status === 424 || res.status === 429 || res.status >= 500) throw new ProviderError(`${name} is not available right now (${res.status}).`, { retryable: true, code: res.status === 429 ? 'throttled' : 'unavailable' });
    return { status: res.status, ok: res.ok, data, why };
  };
}

// ---------------------------------------------------------------- QoreID

/**
 * QoreID. BVN and NIN lookups, face match against the BVN / NIN photo, and AML / PEP screening.
 *  - QoreID's docs list the holder's first and last name as required on BVN and NIN lookups. When only the
 *    number is known (the first step of account opening) the call is sent without them; if QoreID refuses
 *    that, the error is marked `needs_name` and the next provider in the chain answers.
 *  - The docs do not describe the token endpoint. This uses POST /token with { clientId, secret }, answering
 *    { accessToken, expiresIn }; confirm it with QoreID and change `tokenPath` if theirs differs.
 *  - Liveness is offered only through QoreID's own web and mobile SDK, not as an API, so liveness() is not
 *    here: with QoreID alone, matchFace() confirms the person and another provider checks liveness.
 * @param {{ clientId: string, secret: string, baseUrl?: string, tokenPath?: string, premium?: boolean, timeoutMs?: number, fetchImpl?: typeof fetch, now?: () => number }} options
 */
export function createQoreId({ clientId, secret, baseUrl = 'https://api.qoreid.com', tokenPath = '/token', premium = true, timeoutMs = 30_000, fetchImpl = fetch, now = () => Date.now() }) {
  if (!clientId || !secret) throw new Error('QOREID_CLIENT_ID and QOREID_SECRET must both be set.');
  const call = client('QoreID', fetchImpl, timeoutMs);
  const u = (path) => new URL(path, baseUrl);
  let token = null;
  async function bearer() {
    if (token && token.until > now()) return token.value;
    const { data, why } = await call(u(tokenPath), { method: 'POST', body: { clientId, secret } });
    const value = data?.accessToken ?? data?.access_token;
    if (!value) throw new ProviderError(`QoreID did not give an access token: ${why}`, { code: 'auth' });
    token = { value, until: now() + Math.max(30, Number(data.expiresIn ?? data.expires_in ?? 600) - 60) * 1000 };
    return value;
  }
  const post = async (path, body) => call(u(path), { method: 'POST', headers: { Authorization: `Bearer ${await bearer()}` }, body });

  async function lookup(kind, number, expected) {
    const path = kind === 'bvn' ? `bvn-${premium ? 'premium' : 'basic'}` : premium ? 'nin-premium' : 'nin';
    const { status, ok, data, why } = await post(`/v1/ng/identities/${path}/${number}`, {
      ...(expected?.firstName ? { firstname: expected.firstName, lastname: expected.lastName } : {}),
      ...(expected?.dateOfBirth ? { dob: expected.dateOfBirth } : {})
    });
    if (status === 404) return { status: 'not_found' };
    if (!ok) {
      if (!expected?.firstName && /first|last|name/i.test(why)) throw new ProviderError('QoreID needs the customer\'s name to look up this number.', { retryable: true, code: 'needs_name' });
      throw new ProviderError(`QoreID rejected the request: ${why}`, { code: 'invalid' });
    }
    // The premium NIN answer is flat; the others nest the record under "bvn" or "nin".
    const record = data?.[kind] && typeof data[kind] === 'object' ? data[kind] : data ?? {};
    const r = identityRecord(record);
    if (!r.firstName && !r.lastName) return { status: 'not_found' };
    return { status: r.watchlisted ? 'watchlisted' : 'found', ...r };
  }

  return {
    name: 'QoreID',
    mode: 'live', // QoreID does not mark its keys as test or live
    verifyBvn: (number, expected) => lookup('bvn', number, expected),
    verifyNin: (number, expected) => lookup('nin', number, expected),
    async matchFace(type, number, image) {
      const { ok, data, why } = await post(`/v1/ng/identities/face-verification/${type}`, { idNumber: number, photoBase64: rawBase64(image) });
      const check = data?.summary?.face_verification_check;
      if (!ok || !check) throw new ProviderError(`QoreID gave no face match result: ${why}`, { code: 'invalid' });
      return { match: check.match === true, confidence: num(check.match_score), reference: str(data?.id) };
    },
    async screen(person) {
      const entityName = [person.firstName, person.middleName, person.lastName].filter(Boolean).join(' ');
      const { ok, data, why } = await post('/v2/ng/identities/aml-pep-1', { entityName, type: 'individual', country: ['Nigeria'], ...(person.gender ? { gender: person.gender } : {}) });
      if (!ok || !data?.aml_pep) throw new ProviderError(`QoreID could not screen this person: ${why}`, { code: 'invalid' });
      const out = { reference: str(data.id), sanctions: [], pep: [], adverseMedia: [], riskRank: str(data.aml_pep.Case_Outcome?.Status), riskScore: num(data.aml_pep.Case_Outcome?.Score) };
      for (const entity of data.aml_pep.entitychecks ?? []) {
        for (const [list, hits] of Object.entries(entity?.hits ?? {})) {
          const target = /pep/i.test(list) ? out.pep : /media/i.test(list) ? out.adverseMedia : out.sanctions;
          for (const hit of Array.isArray(hits) ? hits : [hits]) {
            if (hit && typeof hit === 'object') target.push({ name: str(hit.name ?? hit.entityName) ?? entityName, score: num(hit.score ?? hit.matchScore) ?? 100, source: str(list), details: str(hit.description ?? hit.position) });
          }
        }
        // The docs show counts but not the shape of each hit: a count without readable hits still needs a person.
        for (const [list, count] of Object.entries(entity?.HitsFound ?? {})) {
          const target = /pep/i.test(list) ? out.pep : /media/i.test(list) ? out.adverseMedia : out.sanctions;
          if (Number(count) > 0 && !target.length) target.push({ name: entityName, score: 100, source: `QoreID ${list}`, details: `${count} hit(s): open the report on the QoreID portal` });
        }
      }
      return out;
    }
  };
}

// ---------------------------------------------------------------- Dojah

/**
 * Dojah: BVN and NIN lookups, liveness, face match, and sanctions / PEP / adverse media screening.
 * Its docs say direct BVN lookup is no longer sold to new customers, so confirm the bank's Dojah plan has it.
 * @param {{ appId: string, secretKey: string, baseUrl?: string, adverseMedia?: boolean, timeoutMs?: number, fetchImpl?: typeof fetch }} options
 */
export function createDojah({ appId, secretKey, baseUrl = 'https://api.dojah.io', adverseMedia = false, timeoutMs = 30_000, fetchImpl = fetch }) {
  if (!appId || !secretKey) throw new Error('DOJAH_APP_ID and DOJAH_SECRET_KEY must both be set.');
  const call = client('Dojah', fetchImpl, timeoutMs);
  const headers = { Authorization: secretKey, AppId: appId };
  const u = (path) => new URL(path, baseUrl);
  const wanted = ({ ok, data, why }, what) => {
    if (!ok || !data?.entity) throw new ProviderError(`Dojah gave no ${what}: ${why}`, { code: 'invalid' });
    return data.entity;
  };

  async function lookup(kind, number) {
    const answer = await call(u(kind === 'bvn' ? `/api/v1/kyc/bvn/full?bvn=${number}` : `/api/v1/kyc/nin?nin=${number}`), { headers });
    if (answer.status === 404 || (answer.status === 400 && /not found|invalid/i.test(answer.why))) return { status: 'not_found' };
    const r = identityRecord(wanted(answer, 'identity record'));
    return { status: r.watchlisted ? 'watchlisted' : 'found', ...r };
  }

  return {
    name: 'Dojah',
    mode: /sandbox/.test(baseUrl) || /^test_/.test(secretKey) ? 'sandbox' : 'live',
    verifyBvn: (number) => lookup('bvn', number),
    verifyNin: (number) => lookup('nin', number),
    async liveness(image) {
      const e = wanted(await call(u('/api/v1/ml/liveness'), { method: 'POST', headers, body: { image: rawBase64(image) } }), 'liveness result');
      if (e.face?.face_detected === false || e.face?.multiface_detected === true) return { confidence: 0, live: false, reference: null };
      return { confidence: num(e.liveness?.liveness_probability) ?? 0, live: e.liveness?.liveness_check === true, reference: null };
    },
    async matchFace(type, number, image) {
      const e = wanted(await call(u(`/api/v1/kyc/${type}/verify`), { method: 'POST', headers, body: { [type]: number, selfie_image: rawBase64(image) } }), 'face match result');
      return { match: e.selfie_verification?.match === true, confidence: num(e.selfie_verification?.confidence_value), reference: null };
    },
    async screen(person) {
      const [y, m, d] = String(person.dateOfBirth ?? '').split('-');
      const e = wanted(await call(u('/api/v2/aml/screening'), {
        method: 'POST', headers,
        body: {
          schema: 'individual',
          properties: {
            names: [person.firstName, person.middleName, person.lastName].filter(Boolean).join(' '), id_number: '', nationality: 'Nigeria',
            ...(person.gender ? { gender: person.gender } : {}), ...(d ? { date_of_birth: `${d}-${m}-${y}` } : {})
          },
          screening_options: { pep_check: true, sanction: true, adverse_media_check: adverseMedia, watchlists: [], match_threshold: 0.8 }
        }
      }), 'screening result');
      const out = { reference: str(e.entity_id), sanctions: [], pep: [], adverseMedia: [], riskRank: str(e.risk_level), riskScore: null };
      for (const r of e.results ?? []) {
        const type = String(r.source_type ?? '').toLowerCase();
        const target = type === 'pep' ? out.pep : /media/.test(type) ? out.adverseMedia : out.sanctions;
        // Dojah names a match strength, not a number: a confirmed match counts in full, others still need a look.
        target.push({ name: str(r.name) ?? 'Unnamed record', score: /confirmed/i.test(r.match_strength ?? '') ? 100 : 85, source: str(r.source) ?? `Dojah ${r.source_type ?? 'list'}`, details: str(r.positions ?? r.other_information ?? r.articles?.[0]?.headline) });
      }
      return out;
    }
  };
}
