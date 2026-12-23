// Identity checks (BVN, NIN) and sanctions / PEP / adverse media screening.
//
// Two providers answer the same questions:
//  - Prembly (https://docs.prembly.com), used when PREMBLY_API_KEY is set. Sandbox keys (test_sk_...)
//    return Prembly's fixed sample answers and are never charged; live keys (live_sk_...) are billed
//    per call (screening is about NGN 500 a person).
//  - A local simulator with fictional records, for demos and tests: no network and no cost.
//
// Answers are normalised here, so the rest of the service never sees a provider's own field names.
import { randomUUID } from 'node:crypto';

export class ProviderError extends Error {
  /** @param {string} message @param {{ retryable?: boolean, code?: string | null }} [options] */
  constructor(message, { retryable = false, code = null } = {}) {
    super(message);
    this.name = 'ProviderError';
    this.retryable = retryable;
    this.code = code;
  }
}

// ---------------------------------------------------------------- names and dates

const nameParts = (value) =>
  String(value ?? '')
    .normalize('NFKD')
    .replace(/[̀-ͯ]/g, '')
    .toLowerCase()
    .replace(/[^a-z\s'-]/g, ' ')
    .split(/[\s'-]+/)
    .filter(Boolean);

/** How alike two names are, 0-100: name parts they share over the longer name's parts. Order does not matter. */
export function nameSimilarity(a, b) {
  const x = new Set(nameParts(a));
  const y = new Set(nameParts(b));
  if (!x.size || !y.size) return 0;
  let shared = 0;
  for (const part of x) if (y.has(part)) shared++;
  return Math.round((shared / Math.max(x.size, y.size)) * 100);
}

/** Whether an identity record belongs to this person: their first and last names must both be on it, in any order. */
export function namesAgree(record, person) {
  const onRecord = new Set(nameParts([record.firstName, record.middleName, record.lastName].join(' ')));
  if (!onRecord.size) return false;
  return [person.firstName, person.lastName].every((name) => {
    const parts = nameParts(name);
    return parts.length > 0 && parts.every((p) => onRecord.has(p));
  });
}

const MONTHS = { jan: 1, feb: 2, mar: 3, apr: 4, may: 5, jun: 6, jul: 7, aug: 8, sep: 9, oct: 10, nov: 11, dec: 12 };

/** A date as YYYY-MM-DD from the shapes Fineract and identity sources use, or null. Numeric dates are read day first. */
export function isoDate(value) {
  if (!value) return null;
  const out = (y, m, d) => {
    const [Y, M, D] = [Number(y), Number(m), Number(d)];
    if (!(Y > 1900 && M >= 1 && M <= 12 && D >= 1 && D <= 31)) return null;
    return `${Y}-${String(M).padStart(2, '0')}-${String(D).padStart(2, '0')}`;
  };
  if (Array.isArray(value)) return out(value[0], value[1], value[2]);
  const s = String(value).trim();
  let m;
  if ((m = /^(\d{4})-(\d{1,2})-(\d{1,2})/.exec(s))) return out(m[1], m[2], m[3]);
  if ((m = /^(\d{1,2})[-/ ]([A-Za-z]{3})[A-Za-z]*[-/ ,]+(\d{4})$/.exec(s))) return out(m[3], MONTHS[m[2].toLowerCase()], m[1]);
  if ((m = /^(\d{1,2})[-/.](\d{1,2})[-/.](\d{4})$/.exec(s))) return out(m[3], m[2], m[1]);
  return null;
}

// ---------------------------------------------------------------- normalising answers

export const str = (v) => {
  if (v === null || v === undefined) return null;
  if (Array.isArray(v)) return v.map(str).filter(Boolean).join('; ') || null;
  if (typeof v === 'object') return str(v.name ?? v.title ?? v.value ?? null);
  const s = String(v).trim();
  return s ? s.slice(0, 300) : null;
};
export const num = (v) => {
  const n = typeof v === 'string' ? Number(v.replace('%', '')) : v;
  return typeof n === 'number' && Number.isFinite(n) ? n : null;
};

/** The first array (or object) found under any of these keys, looking a few levels down. */
function find(root, keys, want = 'array') {
  const queue = [[root, 0]];
  while (queue.length) {
    const [node, depth] = queue.shift();
    if (!node || typeof node !== 'object' || depth > 4) continue;
    for (const key of keys) {
      const v = node[key];
      if (want === 'array' ? Array.isArray(v) : v && typeof v === 'object' && !Array.isArray(v)) return v;
    }
    for (const v of Object.values(node)) if (v && typeof v === 'object') queue.push([v, depth + 1]);
  }
  return null;
}

function matchList(list) {
  return (Array.isArray(list) ? list : []).filter((m) => m && typeof m === 'object').map((m) => {
    let score = num(m.percentage_name_match ?? m.match_percentage ?? m.match_score ?? m.score ?? m.confidence);
    if (score !== null && score <= 1) score = Math.round(score * 100);
    return {
      name: str(m.name ?? m.full_name ?? m.fullName ?? m.entity_name ?? m.caption ?? m.title) ?? 'Unnamed record',
      // A match without a score is treated as a full match: the provider listed it, so a person should look.
      score: score ?? 100,
      source: str(m.source ?? m.sources ?? m.list ?? m.list_name ?? m.dataset ?? m.datasets ?? m.program ?? m.programs),
      details: str(m.position ?? m.positions ?? m.role ?? m.description ?? m.reason ?? m.remarks ?? m.summary)
    };
  });
}

/** A screening answer as { reference, sanctions[], pep[], adverseMedia[], riskRank, riskScore }. */
export function normaliseScreening(body) {
  const data = body?.data ?? {};
  const risk = find(data, ['screening_result', 'rule_evaluation', 'risk'], 'object') ?? {};
  return {
    reference: str(body?.verification?.reference ?? body?.verification?.verification_id ?? data.reference ?? data.id ?? data.verification_id),
    sanctions: matchList(find(data, ['sanction', 'sanctions', 'sanction_list', 'sanctions_list'])),
    pep: matchList(find(data, ['pep', 'peps', 'pep_list'])),
    adverseMedia: matchList(find(data, ['adverse_media', 'adverseMedia', 'media', 'media_search'])),
    riskRank: str(risk.risk_rank ?? risk.rank ?? null),
    riskScore: num(risk.final_risk_score ?? risk.score ?? null)
  };
}

/** Gender as Fineract names it (Male / Female), or null. */
export function genderOf(value) {
  const g = String(value ?? '').trim().toLowerCase();
  return g === 'm' || g === 'male' ? 'Male' : g === 'f' || g === 'female' ? 'Female' : null;
}

/** A Nigerian mobile number as 0XXXXXXXXXX, or null. */
export function localPhone(value) {
  const digits = String(value ?? '').replace(/\D/g, '');
  if (/^234\d{10}$/.test(digits)) return `0${digits.slice(3)}`;
  if (/^0\d{10}$/.test(digits)) return digits;
  if (/^\d{10}$/.test(digits)) return `0${digits}`;
  return null;
}

/** One address line plus city and state, from the many shapes identity sources use. Null when there is none. */
export function addressOf(d) {
  const home = d.residence && typeof d.residence === 'object' ? d.residence : {};
  const line = str(d.residential_address ?? d.residentialAddress ?? d.residence_address ?? d.residence_AdressLine1 ?? d.residence_address_line_1 ?? home.address1 ?? home.address ?? d.address);
  const city = str(d.residence_town ?? d.residenceTown ?? d.residence_lga ?? d.lga_of_residence ?? d.lgaOfResidence ?? home.lga ?? home.town);
  const state = str(d.residence_state ?? d.residenceState ?? d.state_of_residence ?? d.stateOfResidence ?? home.state);
  return line || city || state ? { line, city, state } : null;
}

/** The fields every identity source has, under one set of names. Providers use many spellings. */
export function identityRecord(d) {
  return {
    firstName: str(d.firstName ?? d.firstname ?? d.first_name),
    middleName: str(d.middleName ?? d.middlename ?? d.middle_name ?? d.other_names),
    lastName: str(d.lastName ?? d.lastname ?? d.surname ?? d.last_name),
    dateOfBirth: isoDate(d.dateOfBirth ?? d.birthdate ?? d.date_of_birth ?? d.dob),
    gender: genderOf(d.gender ?? d.sex),
    phone: localPhone(d.phoneNumber ?? d.phoneNumber1 ?? d.phone_number ?? d.telephoneno ?? d.phone_number1 ?? d.phone ?? d.mobile),
    address: addressOf(d),
    watchlisted: /^(true|yes|1)$/i.test(String(d.watchListed ?? d.watchlisted ?? d.watch_listed ?? ''))
  };
}

/**
 * An identity answer as { status: 'found' | 'not_found' | 'watchlisted', firstName, middleName, lastName,
 * dateOfBirth, gender, phone, address, watchlisted }.
 */
export function normaliseIdentity(code, body) {
  const d = body?.nin_data && typeof body.nin_data === 'object' ? body.nin_data : body?.data && typeof body.data === 'object' ? body.data : {};
  const record = identityRecord(d);
  if (code === '00') return { status: record.watchlisted ? 'watchlisted' : 'found', ...record };
  if (code === '01') return { status: 'not_found' };
  if (code === '07') return { status: 'watchlisted', ...record, watchlisted: true };
  if (code === '08') throw new ProviderError('Prembly refused a repeat check of this ID so soon (duplicate prevention). It is tried again later.', { retryable: true, code: 'duplicate' });
  throw new ProviderError(`Unexpected identity answer from Prembly (response code ${code ?? 'missing'}).`);
}

// ---------------------------------------------------------------- Prembly

export const detail = (body) => str(body?.detail ?? body?.message ?? body?.errors) ?? 'no detail given';

/**
 * @param {{ apiKey: string, baseUrl?: string, timeoutMs?: number, retries?: number, adverseMedia?: boolean,
 *           fetchImpl?: typeof fetch, sleep?: (ms: number) => Promise<void> }} options
 */
export function createPrembly({ apiKey, baseUrl = 'https://api.prembly.com', timeoutMs = 20_000, retries = 3, adverseMedia = false, fetchImpl = fetch, sleep }) {
  if (!apiKey) throw new Error('PREMBLY_API_KEY is not set.');
  if (/^(test|live)_pk_/.test(apiKey)) throw new Error('PREMBLY_API_KEY is a public key (…_pk_…). The API needs the secret key (test_sk_… or live_sk_…).');
  const wait = sleep ?? ((ms) => new Promise((resolve) => setTimeout(resolve, ms)));
  const base = new URL(baseUrl);

  async function call(path, body) {
    let lastError = null;
    for (let attempt = 1; attempt <= retries; attempt++) {
      let res;
      let data = null;
      try {
        res = await fetchImpl(new URL(path, base), {
          method: 'POST',
          headers: { 'X-API-Key': apiKey, 'Content-Type': 'application/json', Accept: 'application/json' },
          body: JSON.stringify(body),
          signal: AbortSignal.timeout(timeoutMs)
        });
        data = await res.json().catch(() => null);
      } catch (error) {
        lastError = new ProviderError(`Prembly did not answer (${error?.name === 'TimeoutError' ? 'timed out' : error?.message}).`, { retryable: true, code: 'network' });
        if (attempt < retries) await wait(1000 * 2 ** (attempt - 1));
        continue;
      }
      const code = typeof data?.response_code === 'string' ? data.response_code : null;
      if (res.status === 401) throw new ProviderError('Prembly refused the API key. Check PREMBLY_API_KEY.', { code: 'auth' });
      if (res.status === 403) {
        throw new ProviderError("Prembly refused the request: the organisation isn't verified for live use yet, or this server's IP address is not on its allow list.", { code: 'forbidden' });
      }
      if (res.status === 402 || code === '04' || code === '03') {
        throw new ProviderError('The Prembly wallet is empty or missing. Top it up on the Prembly dashboard.', { code: 'wallet' });
      }
      if (res.status === 429 || res.status >= 500 || code === '02' || code === '99') {
        lastError = new ProviderError(
          res.status === 429 ? 'Prembly is limiting how fast we call it.' : code === '02' ? 'The identity source behind Prembly is down.' : `Prembly had an error (${res.status}).`,
          { retryable: true, code: res.status === 429 ? 'throttled' : 'unavailable' }
        );
        const seconds = Math.min(30, Number(data?.errors?.wait_seconds) || 2 ** attempt);
        if (attempt < retries) await wait(seconds * 1000);
        continue;
      }
      if (code === '05' || res.status === 400) throw new ProviderError(`Prembly rejected the request: ${detail(data)}`, { code: 'invalid' });
      if (!res.ok) throw new ProviderError(`Prembly answered ${res.status}: ${detail(data)}`);
      return { code, data };
    }
    throw lastError;
  }

  return {
    name: 'Prembly',
    mode: apiKey.startsWith('live_') ? 'live' : 'sandbox',

    /** Sanctions and PEP lists (and adverse media when switched on) for one person. */
    async screen(person) {
      const { code, data } = await call('/api/v1/verification/aml-screening/', {
        first_name: person.firstName,
        last_name: person.lastName,
        ...(person.middleName ? { other_name: person.middleName } : {}),
        ...(person.dateOfBirth ? { dob: person.dateOfBirth } : {}),
        ...(person.gender ? { gender: person.gender } : {}),
        check_type: ['sanction', 'pep'],
        media_search: adverseMedia
      });
      if (code !== '00') throw new ProviderError(`Prembly could not screen this person (response code ${code ?? 'missing'}): ${detail(data)}`);
      return normaliseScreening(data);
    },

    /** Full BVN lookup: names, date of birth and NIBSS's watch-list flag. */
    async verifyBvn(number) {
      const { code, data } = await call('/api/v1/verification/api/bvn/', { number });
      return normaliseIdentity(code, data);
    },

    async verifyNin(number) {
      const { code, data } = await call('/api/v1/verification/api/nin_basic/', { number });
      return normaliseIdentity(code, data);
    },

    /** Is this a live person in front of the camera? Prembly gives a confidence; the bank sets the pass mark. */
    async liveness(image) {
      const { data } = await call('/api/v1/verification/api/liveliness_check/', { image });
      const d = data?.confidence !== undefined ? data : data?.data ?? {};
      const confidence = num(d.confidence_in_percentage) ?? (num(d.confidence) === null ? null : num(d.confidence) * 100);
      if (confidence === null) throw new ProviderError(`Prembly gave no liveness result: ${detail(data)}`);
      return { confidence, live: null, reference: str(data?.reference_id) };
    },

    /** Does this face belong to the owner of the BVN or NIN? */
    async matchFace(type, number, image) {
      const { data } = await call(`/api/v1/verification/api/${type === 'bvn' ? 'bvn' : 'nin'}_w_face/`, { number, image });
      const face = data?.face_data ?? data?.data?.face_data;
      if (!face) throw new ProviderError(`Prembly gave no face match result: ${detail(data)}`);
      return { match: face.status === true, confidence: num(face.confidence), reference: str(data?.reference_id) };
    }
  };
}

// ---------------------------------------------------------------- Korapay (identity only)

/**
 * Korapay identity checks (https://developers.korapay.com/docs/nigeria-bvn, .../nigeria-nin): a BVN or NIN
 * lookup with the customer's consent. Korapay does not screen sanctions or PEP lists, so it is used for
 * identity next to Prembly or the simulator for screening. Test keys answer with Korapay's sample records
 * (BVN 22222222222, NIN 55555555555; 00000000000 is "not found").
 * @param {{ secretKey: string, baseUrl?: string, timeoutMs?: number, fetchImpl?: typeof fetch }} options
 */
export function createKorapayIdentity({ secretKey, baseUrl = 'https://api.korapay.com', timeoutMs = 20_000, fetchImpl = fetch }) {
  if (!secretKey) throw new Error('KORAPAY_SECRET_KEY is not set.');
  if (/^pk_/.test(secretKey)) throw new Error('KORAPAY_SECRET_KEY is a public key (pk_...). Identity checks need the secret key (sk_...).');
  const base = new URL(baseUrl);

  async function lookup(kind, number) {
    let res;
    let body = null;
    try {
      res = await fetchImpl(new URL(`/merchant/api/v1/identities/ng/${kind}`, base), {
        method: 'POST',
        headers: { Authorization: `Bearer ${secretKey}`, 'Content-Type': 'application/json', Accept: 'application/json' },
        body: JSON.stringify({ id: number, verification_consent: true }),
        signal: AbortSignal.timeout(timeoutMs)
      });
      body = await res.json().catch(() => null);
    } catch (error) {
      throw new ProviderError(`Korapay did not answer (${error?.name === 'TimeoutError' ? 'timed out' : error?.message}).`, { retryable: true, code: 'network' });
    }
    if (res.status === 401) throw new ProviderError('Korapay refused the key. Check KORAPAY_SECRET_KEY.', { code: 'auth' });
    if (res.status === 429 || res.status >= 500) throw new ProviderError(`Korapay is not available right now (${res.status}).`, { retryable: true, code: 'unavailable' });
    if (res.ok && body?.status === true && body.data) {
      const record = identityRecord(body.data);
      return { status: record.watchlisted ? 'watchlisted' : 'found', ...record };
    }
    if (res.status === 404 || res.status === 400 || /not found|invalid|could not be verified/i.test(String(body?.message ?? ''))) return { status: 'not_found' };
    throw new ProviderError(`Korapay answered ${res.status}: ${detail(body)}`);
  }

  return {
    name: 'Korapay',
    mode: secretKey.startsWith('sk_live') ? 'live' : 'sandbox',
    verifyBvn: (number) => lookup('bvn', number),
    verifyNin: (number) => lookup('nin', number)
  };
}

/** Uses one provider for identity (BVN, NIN) and another for screening. */
/** Kept for callers that pair exactly two providers; createChain() in provider-chain.mjs is the general form. */
export function combineProviders(screening, identity) {
  if (!identity || identity === screening) return screening;
  return {
    name: `${screening.name} + ${identity.name}`,
    mode: [screening.mode, identity.mode].includes('live') ? 'live' : screening.mode === 'simulator' && identity.mode === 'simulator' ? 'simulator' : 'sandbox',
    screen: (person) => screening.screen(person),
    verifyBvn: (number, expected) => identity.verifyBvn(number, expected),
    verifyNin: (number, expected) => identity.verifyNin(number, expected)
  };
}

// ---------------------------------------------------------------- simulator

/** Fictional records only. Nothing here describes a real person. */
export const SIMULATED_WATCHLIST = [
  { list: 'sanction', name: 'Bako Sanctiontest', source: 'Simulated sanctions list (test data)', details: 'Fictional entry for testing sanctions handling' },
  { list: 'pep', name: 'Ada Peptest', source: 'Simulated PEP list (test data)', details: 'Fictional entry: former state commissioner' },
  { list: 'adverse_media', name: 'Tunde Mediatest', source: 'Simulated news archive (test data)', details: 'Fictional fraud allegation' }
];

/** BVNs and NINs with special answers in the simulator. */
export const SIMULATED_IDS = { notFound: '00000000000', watchlisted: '11111111111', someoneElse: '22222222222' };

/**
 * Fictional people the simulator knows by BVN and NIN, for demos: the seeded customers, people who can open
 * an account online, a child for a minor's account, and a BVN and NIN that belong to different people.
 */
export const SIMULATED_PEOPLE = [
  { bvn: '22212345601', nin: '70012345601', firstName: 'Adaeze', middleName: 'Chioma', lastName: 'Okafor', dateOfBirth: '1991-04-17', gender: 'Female', phone: '08030000101' },
  { bvn: '22212345602', nin: '70012345602', firstName: 'Ibrahim', middleName: 'Sani', lastName: 'Musa', dateOfBirth: '1985-11-02', gender: 'Male', phone: '08030000102' },
  { bvn: '22212345603', nin: '70012345603', firstName: 'Folake', middleName: 'Bisi', lastName: 'Adeyemi', dateOfBirth: '1996-08-25', gender: 'Female', phone: '08030000103' },
  { bvn: '22212345609', nin: '70012345609', firstName: 'Ada', middleName: null, lastName: 'Peptest', dateOfBirth: '1979-02-14', gender: 'Female', phone: '08030000109' },
  { bvn: '22233344401', nin: '70033344401', firstName: 'Chinedu', middleName: 'Emeka', lastName: 'Obi', dateOfBirth: '1990-03-21', gender: 'Male', phone: '08031110401' },
  { bvn: '22233344402', nin: '70033344402', firstName: 'Aisha', middleName: 'Hauwa', lastName: 'Bello', dateOfBirth: '1994-12-05', gender: 'Female', phone: '08031110402' },
  { bvn: '22233344403', nin: '70033344403', firstName: 'Tunde', middleName: 'Olumide', lastName: 'Bakare', dateOfBirth: '1982-07-30', gender: 'Male', phone: '08031110403' },
  // Children: NIN only (BVN enrolment is for adults).
  { bvn: null, nin: '70033344409', firstName: 'Amara', middleName: 'Ifeoma', lastName: 'Obi', dateOfBirth: '2015-09-12', gender: 'Female', phone: null },
  { bvn: null, nin: '70012345611', firstName: 'Kamsi', middleName: 'Obinna', lastName: 'Okafor', dateOfBirth: '2017-05-03', gender: 'Male', phone: null },
  // A BVN and a NIN that belong to two different people (shows the mismatch message).
  { bvn: '22299900001', nin: null, firstName: 'Musa', middleName: null, lastName: 'Garba', dateOfBirth: '1988-01-15', gender: 'Male', phone: '08031119001' },
  { bvn: null, nin: '70099900002', firstName: 'Grace', middleName: 'Ese', lastName: 'Okoro', dateOfBirth: '1992-06-09', gender: 'Female', phone: '08031119002' }
];

const SIMULATED_ADDRESSES = [
  { line: '14 Test Crescent, Allen Avenue', city: 'Ikeja', state: 'Lagos' },
  { line: '7 Sample Close, Wuse 2', city: 'Abuja', state: 'FCT' },
  { line: '22 Demo Street, Bodija', city: 'Ibadan', state: 'Oyo' },
  { line: '3 Example Road, GRA Phase 2', city: 'Port Harcourt', state: 'Rivers' }
];

const FIRST = ['Chiamaka', 'Emeka', 'Zainab', 'Babatunde', 'Ngozi', 'Yakubu', 'Kemi', 'Uche', 'Halima', 'Segun', 'Ebere', 'Danladi'];
const MIDDLE = ['Adaobi', 'Kayode', 'Fatima', 'Ikenna', 'Bisola', 'Nnamdi', null, 'Funmi'];
const LAST = ['Okeke', 'Abubakar', 'Adebayo', 'Nwachukwu', 'Olawale', 'Eze', 'Danjuma', 'Ogunleye', 'Ibekwe', 'Lawal'];

/**
 * Any other 11-digit number gets a made-up person derived from its last seven digits, so a BVN and a NIN
 * that end the same way belong to the same (fictional) person: 22255500017 and 70055500017, for example.
 */
export function simulatedPerson(number) {
  const known = SIMULATED_PEOPLE.find((p) => p.bvn === number || p.nin === number);
  if (known) return { address: SIMULATED_ADDRESSES[Number(String(number).slice(-2)) % SIMULATED_ADDRESSES.length], ...known };
  const tail = String(number).slice(-7);
  const n = Number(tail);
  const month = (n % 12) + 1;
  const day = (Math.floor(n / 12) % 28) + 1;
  const year = 1960 + (Math.floor(n / 336) % 45);
  return {
    firstName: FIRST[n % FIRST.length],
    middleName: MIDDLE[Math.floor(n / 7) % MIDDLE.length],
    lastName: LAST[Math.floor(n / 13) % LAST.length],
    dateOfBirth: `${year}-${String(month).padStart(2, '0')}-${String(day).padStart(2, '0')}`,
    gender: n % 2 ? 'Male' : 'Female',
    phone: `0803${tail}`,
    address: SIMULATED_ADDRESSES[n % SIMULATED_ADDRESSES.length]
  };
}

const simulatedImageSays = (image, text) => Buffer.from(String(image ?? '').replace(/^data:[^,]*,/, ''), 'base64').includes(text);

export function createSimulator({ watchlist = SIMULATED_WATCHLIST, minScore = 50 } = {}) {
  const identity = (type, number, expected = null) => {
    if (number === SIMULATED_IDS.notFound) return { status: 'not_found' };
    const listed = SIMULATED_PEOPLE.find((p) => p[type] === number);
    const other = SIMULATED_PEOPLE.find((p) => p[type === 'bvn' ? 'nin' : 'bvn'] === number);
    if (other && !listed) return { status: 'not_found' }; // that number is the other kind of ID
    let person;
    if (number === SIMULATED_IDS.someoneElse) person = { firstName: 'Simulated', middleName: null, lastName: 'Otherperson', dateOfBirth: null, gender: null, phone: null };
    else if (listed) person = simulatedPerson(number);
    // A customer keyed in by staff before lookups existed: the record agrees with what the bank has.
    else if (expected?.firstName) person = { gender: null, phone: null, ...expected, middleName: expected.middleName ?? null };
    else person = simulatedPerson(number);
    const { bvn: _b, nin: _n, ...record } = person;
    const watchlisted = number === SIMULATED_IDS.watchlisted;
    return { status: watchlisted ? 'watchlisted' : 'found', firstName: null, middleName: null, lastName: null, dateOfBirth: null, gender: null, phone: null, address: null, ...record, watchlisted };
  };
  return {
    name: 'Simulator',
    mode: 'simulator',
    async screen(person) {
      const full = [person.firstName, person.middleName, person.lastName].filter(Boolean).join(' ');
      const hits = watchlist
        .map((entry) => ({ ...entry, score: nameSimilarity(full, entry.name) }))
        .filter((entry) => entry.score >= minScore)
        .map(({ list, name, source, details, score }) => ({ list, name, source, details, score }));
      const of = (list) => hits.filter((h) => h.list === list).map(({ list: _l, ...m }) => m);
      return {
        reference: `SIM-${randomUUID().slice(0, 8)}`,
        sanctions: of('sanction'),
        pep: of('pep'),
        adverseMedia: of('adverse_media'),
        riskRank: hits.length ? 'HIGH' : 'LOW',
        riskScore: hits.length ? Math.max(...hits.map((h) => h.score)) : 0
      };
    },
    async verifyBvn(number, expected) {
      return identity('bvn', number, expected);
    },
    async verifyNin(number, expected) {
      return identity('nin', number, expected);
    },
    // Any picture passes, except one whose data holds the text below, so both outcomes can be shown and tested.
    async liveness(image) {
      const fails = simulatedImageSays(image, 'xmylo-not-live');
      return { confidence: fails ? 12 : 98, live: !fails, reference: `SIM-${randomUUID().slice(0, 8)}` };
    },
    async matchFace(_type, _number, image) {
      const fails = simulatedImageSays(image, 'xmylo-other-face');
      return { match: !fails, confidence: fails ? 21 : 96, reference: `SIM-${randomUUID().slice(0, 8)}` };
    }
  };
}
