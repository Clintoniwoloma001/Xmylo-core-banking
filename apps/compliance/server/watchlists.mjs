// The bank's own sanctions, PEP and internal lists, screened first and at no cost per check. A provider
// (Prembly, then any other in the chain) is the backup: it answers for any kind of list the bank has not
// loaded or has let go stale, or for everything when XMYLO_SCREENING_MODE=both.
//
// Lists come from:
//  - the UN Security Council consolidated list (XML) and the US OFAC SDN list (CSV), downloaded daily when
//    named in XMYLO_WATCHLIST_SOURCES;
//  - CSV files a compliance officer uploads: the Nigeria Sanctions Committee list, a PEP list, the bank's
//    own blacklist. Columns: name (required), aliases (separated by ;), date_of_birth, reference, details.
import { ProviderError, isoDate } from './providers.mjs';

export const LIST_KINDS = { sanction: 'Sanctions', pep: 'PEP', internal: 'Internal blacklist', adverse_media: 'Adverse media' };
export const SOURCES = {
  un: { name: 'UN Security Council consolidated list', kind: 'sanction', url: 'https://scsanctions.un.org/resources/xml/en/consolidated.xml', parse: parseUnXml },
  ofac: { name: 'US OFAC SDN list', kind: 'sanction', url: 'https://www.treasury.gov/ofac/downloads/sdn.csv', parse: parseOfacCsv }
};
const MAX_LIST_BYTES = 60 * 1024 * 1024;

// ---------------------------------------------------------------- reading lists

const ENTITIES = { amp: '&', lt: '<', gt: '>', quot: '"', apos: "'" };
const unescapeXml = (s) => s.replace(/&(#x?[0-9a-f]+|\w+);/gi, (all, e) => (e[0] === '#' ? String.fromCodePoint(e[1].toLowerCase() === 'x' ? parseInt(e.slice(2), 16) : Number(e.slice(1))) : ENTITIES[e.toLowerCase()] ?? all));
const tags = (xml, name) => [...xml.matchAll(new RegExp(`<${name}(?:\\s[^>]*)?>([\\s\\S]*?)</${name}>`, 'g'))].map((m) => m[1]);
const textOf = (xml, name) => {
  const v = tags(xml, name)[0];
  return v ? unescapeXml(v.replace(/<[^>]*>/g, ' ')).replace(/\s+/g, ' ').trim() || null : null;
};

export function parseUnXml(xml) {
  const out = [];
  for (const [block, person] of [...tags(xml, 'INDIVIDUAL').map((b) => [b, true]), ...tags(xml, 'ENTITY').map((b) => [b, false])]) {
    const name = ['FIRST_NAME', 'SECOND_NAME', 'THIRD_NAME', 'FOURTH_NAME'].map((t) => textOf(block, t)).filter(Boolean).join(' ');
    if (!name) continue;
    const born = person ? tags(block, 'INDIVIDUAL_DATE_OF_BIRTH')[0] ?? '' : '';
    out.push({
      name,
      aliases: tags(block, person ? 'INDIVIDUAL_ALIAS' : 'ENTITY_ALIAS').map((a) => textOf(a, 'ALIAS_NAME')).filter(Boolean),
      dateOfBirth: isoDate(textOf(born, 'DATE')) ?? (/^\d{4}$/.test(textOf(born, 'YEAR') ?? '') ? textOf(born, 'YEAR') : null),
      reference: textOf(block, 'REFERENCE_NUMBER'),
      details: textOf(block, 'COMMENTS1')?.slice(0, 300) ?? null,
      person
    });
  }
  if (!out.length) throw new Error('This is not the UN consolidated list, or it is empty.');
  return out;
}

/** Rows of a CSV text: quoted fields, doubled quotes and line breaks inside quotes. */
export function csvRows(text) {
  const rows = [];
  let row = [];
  let field = '';
  let quoted = false;
  const s = text.replace(/^\uFEFF/, '');
  for (let i = 0; i < s.length; i++) {
    const c = s[i];
    if (quoted) {
      if (c === '"' && s[i + 1] === '"') { field += '"'; i++; }
      else if (c === '"') quoted = false;
      else field += c;
    } else if (c === '"') quoted = true;
    else if (c === ',') { row.push(field); field = ''; }
    else if (c === '\n' || c === '\r') {
      if (c === '\r' && s[i + 1] === '\n') i++;
      row.push(field);
      if (row.some((v) => v.trim())) rows.push(row);
      row = [];
      field = '';
    } else field += c;
  }
  row.push(field);
  if (row.some((v) => v.trim())) rows.push(row);
  return rows;
}

/** OFAC's sdn.csv has no header: number, name ("LAST, First Middle"), type, programme, title, ..., remarks. "-0-" is empty. */
export function parseOfacCsv(text) {
  const clean = (v) => { const t = String(v ?? '').trim(); return t && t !== '-0-' ? t : null; };
  const out = [];
  for (const r of csvRows(text)) {
    const name = clean(r[1]);
    if (!name || !/^\d+$/.test(String(r[0]).trim())) continue;
    const type = clean(r[2])?.toLowerCase() ?? '';
    if (type === 'vessel' || type === 'aircraft') continue;
    const remarks = clean(r[11]) ?? '';
    const person = type === 'individual';
    const [last, ...first] = name.split(',');
    out.push({
      name: person && first.length ? `${first.join(' ').trim()} ${last.trim()}` : name,
      aliases: [...remarks.matchAll(/a\.k\.a\. '([^']+)'/g)].map((m) => m[1]),
      dateOfBirth: isoDate(/DOB (\d{1,2} \w{3} \d{4})/.exec(remarks)?.[1]) ?? /DOB (?:circa )?(\d{4})/.exec(remarks)?.[1] ?? null,
      reference: `SDN ${String(r[0]).trim()}`,
      details: [clean(r[3]), clean(r[4])].filter(Boolean).join('; ') || null,
      person
    });
  }
  if (!out.length) throw new Error('This is not the OFAC SDN list, or it is empty.');
  return out;
}

export function parseUploadCsv(text) {
  const [head, ...rows] = csvRows(String(text ?? ''));
  if (!head) throw new Error('The file is empty.');
  const columns = head.map((h) => h.trim().toLowerCase().replace(/[^a-z]+/g, '_').replace(/^_|_$/g, ''));
  const at = (...names) => columns.findIndex((c) => names.includes(c));
  const [name, first, last] = [at('name', 'full_name', 'names'), at('first_name', 'firstname'), at('last_name', 'lastname', 'surname')];
  if (name < 0 && (first < 0 || last < 0)) throw new Error('The first row must have a "name" column (or "first_name" and "last_name").');
  const [aliases, dob, ref, details] = [at('aliases', 'alias', 'aka'), at('date_of_birth', 'dob', 'birth_date'), at('reference', 'ref', 'id'), at('details', 'position', 'reason', 'description', 'title')];
  const out = [];
  for (const r of rows) {
    const full = (name >= 0 ? r[name] : `${r[first] ?? ''} ${r[last] ?? ''}`)?.trim();
    if (!full) continue;
    out.push({
      name: full.slice(0, 200),
      aliases: aliases < 0 ? [] : String(r[aliases] ?? '').split(/[;|]/).map((a) => a.trim()).filter(Boolean).slice(0, 20),
      dateOfBirth: dob < 0 ? null : isoDate(r[dob]) ?? (/^\d{4}$/.test(String(r[dob]).trim()) ? String(r[dob]).trim() : null),
      reference: ref < 0 ? null : String(r[ref] ?? '').trim().slice(0, 100) || null,
      details: details < 0 ? null : String(r[details] ?? '').trim().slice(0, 300) || null,
      person: true
    });
  }
  if (!out.length) throw new Error('No names were found in the file.');
  return out;
}

// ---------------------------------------------------------------- matching

const tokensOf = (name) => [...new Set(String(name ?? '').normalize('NFKD').replace(/[\u0300-\u036f]/g, '').toLowerCase().replace(/[^a-z\s'-]/g, ' ').replace(/'/g, '').split(/[\s-]+/).filter((t) => t.length > 1 && !['al', 'bin', 'ibn', 'the', 'of'].includes(t)))];

/** Jaro-Winkler similarity, 0-1: tolerant of spelling variants such as Mohammed / Muhammad. */
export function similarity(a, b) {
  if (a === b) return 1;
  const reach = Math.max(0, Math.floor(Math.max(a.length, b.length) / 2) - 1);
  const [ha, hb] = [new Array(a.length).fill(false), new Array(b.length).fill(false)];
  let m = 0;
  for (let i = 0; i < a.length; i++) {
    for (let j = Math.max(0, i - reach); j < Math.min(b.length, i + reach + 1); j++) {
      if (!hb[j] && a[i] === b[j]) { ha[i] = hb[j] = true; m++; break; }
    }
  }
  if (!m) return 0;
  let t = 0;
  for (let i = 0, k = 0; i < a.length; i++) {
    if (!ha[i]) continue;
    while (!hb[k]) k++;
    if (a[i] !== b[k++]) t++;
  }
  const jaro = (m / a.length + m / b.length + (m - t / 2) / m) / 3;
  let prefix = 0;
  while (prefix < 4 && a[prefix] && a[prefix] === b[prefix]) prefix++;
  return jaro + prefix * 0.1 * (1 - jaro);
}
const CLOSE = 0.84;

/** A searchable copy of the entries: by name part, so one search touches only the entries that could match. */
export function buildIndex(entries) {
  const byToken = new Map();
  entries.forEach((entry, i) => {
    for (const name of [entry.name, ...(entry.aliases ?? [])]) {
      const parts = tokensOf(name);
      for (const t of parts) {
        if (!byToken.has(t)) byToken.set(t, []);
        byToken.get(t).push({ i, name, parts });
      }
    }
  });
  return { entries, byToken };
}

/**
 * Entries that resemble this person, best first. The score averages how much of the person's name is on the
 * entry and how much of the entry's name is on the person; a different birth year lowers it, the same date raises it.
 */
export function searchIndex({ entries, byToken }, person, minScore = 60) {
  const wanted = tokensOf([person.firstName, person.middleName, person.lastName].filter(Boolean).join(' '));
  if (!wanted.length) return [];
  const names = new Map(); // "entry|name" -> { i, name, parts, best: Map(wanted token -> similarity) }
  for (const w of wanted) {
    for (const [token, places] of byToken) {
      const s = similarity(w, token);
      if (s < CLOSE) continue;
      for (const p of places) {
        const key = `${p.i}|${p.name}`;
        if (!names.has(key)) names.set(key, { ...p, best: new Map() });
        const best = names.get(key).best;
        best.set(w, Math.max(best.get(w) ?? 0, s));
      }
    }
  }
  const found = new Map();
  for (const { i, name, parts, best } of names.values()) {
    if (best.size < Math.min(2, wanted.length, parts.length)) continue;
    const sum = [...best.values()].reduce((a, b) => a + b, 0);
    let score = 50 * Math.min(1, sum / wanted.length) + 50 * Math.min(1, sum / parts.length);
    const [mine, theirs] = [person.dateOfBirth, entries[i].dateOfBirth];
    if (mine && theirs) {
      if (mine === theirs) score += 10;
      else if (Math.abs(Number(mine.slice(0, 4)) - Number(theirs.slice(0, 4))) > 1) score -= 25;
    }
    score = Math.round(Math.max(0, Math.min(100, score)));
    if (score >= minScore && score > (found.get(i)?.score ?? 0)) found.set(i, { score, matchedName: name, entry: entries[i] });
  }
  return [...found.values()].sort((a, b) => b.score - a.score).slice(0, 25);
}

// ---------------------------------------------------------------- lists in use

/**
 * @param {{ store: object, backup: { screen: Function }, mode?: 'first' | 'both', maxAgeDays?: number, sources?: string[],
 *           fetchImpl?: typeof fetch, log?: (l: string) => void, now?: () => number }} options
 */
export function createWatchlists({ store, backup, mode = 'first', maxAgeDays = 7, sources = [], fetchImpl = fetch, log = () => {}, now = () => Date.now() }) {
  let cache = null;
  let lastTry = 0;
  const DAY = 86_400_000;
  // Downloaded lists go stale; uploaded ones are the bank's to keep current, and get longer.
  const fresh = (l) => now() - l.loadedAt < (l.source === 'upload' ? 90 : maxAgeDays) * DAY;
  const lists = () => {
    cache ??= store.watchlists().map((l) => ({ ...l, index: buildIndex(store.watchlistEntries(l.id)) }));
    return cache;
  };
  const view = ({ index: _index, ...l }) => ({ ...l, kindLabel: LIST_KINDS[l.kind], stale: !fresh(l) });

  function localHits(person) {
    const hits = { sanctions: [], pep: [], adverseMedia: [] };
    for (const l of lists()) {
      const target = l.kind === 'pep' ? hits.pep : l.kind === 'adverse_media' ? hits.adverseMedia : hits.sanctions;
      for (const h of searchIndex(l.index, person)) {
        target.push({ name: h.entry.name, score: h.score, source: [l.name, h.entry.reference].filter(Boolean).join(', '), details: [h.matchedName !== h.entry.name ? `matched on alias "${h.matchedName}"` : null, h.entry.dateOfBirth ? `born ${h.entry.dateOfBirth}` : null, h.entry.details].filter(Boolean).join('; ') || null });
      }
    }
    return hits;
  }

  function save({ name, kind, source, entries, actor }) {
    const id = store.replaceWatchlist({ name, kind, source, entries });
    cache = null;
    store.audit('watchlist_loaded', { actor, detail: { name, kind, source, entries: entries.length } });
    return { id, name, kind, entries: entries.length };
  }

  async function download(key, actor = null) {
    const s = SOURCES[key];
    if (!s) throw new Error(`Unknown list "${key}". Choose ${Object.keys(SOURCES).join(' or ')}.`);
    const res = await fetchImpl(s.url, { signal: AbortSignal.timeout(120_000), redirect: 'follow' });
    if (!res.ok) throw new Error(`${s.name}: the publisher answered ${res.status}.`);
    const text = await res.text();
    if (text.length > MAX_LIST_BYTES) throw new Error(`${s.name}: the file is larger than expected.`);
    const entries = s.parse(text);
    // A truncated download must not quietly replace a full list.
    const old = store.watchlists().find((l) => l.source === key);
    if (old && entries.length < old.entries / 2) throw new Error(`${s.name}: only ${entries.length} entries, against ${old.entries} before. Kept the old list.`);
    return save({ name: s.name, kind: s.kind, source: key, entries, actor });
  }

  return {
    async screen(person) {
      const loaded = lists();
      const covered = (kinds) => loaded.some((l) => kinds.includes(l.kind) && fresh(l));
      const have = { sanctions: covered(['sanction']), pep: covered(['pep']) };
      const mine = localHits(person);
      const summary = { reference: `LIST-${now().toString(36).toUpperCase()}`, riskRank: null, riskScore: null };
      if (mode !== 'both' && have.sanctions && have.pep) return { ...summary, ...mine, provider: "The bank's lists" };
      let theirs;
      try {
        theirs = await backup.screen(person);
      } catch (error) {
        // Good enough only when the bank's own lists already cover everything.
        if (error instanceof ProviderError && have.sanctions && have.pep) return { ...summary, ...mine, provider: "The bank's lists (backup provider unavailable)" };
        throw error;
      }
      if (!loaded.length) return theirs;
      const merge = (a, b) => [...a, ...b.filter((x) => !a.some((y) => y.name.toLowerCase() === x.name.toLowerCase()))];
      return {
        ...theirs,
        sanctions: merge(mine.sanctions, theirs.sanctions),
        pep: merge(mine.pep, theirs.pep),
        adverseMedia: merge(mine.adverseMedia, theirs.adverseMedia),
        provider: `The bank's lists + ${theirs.provider ?? backup.name}`
      };
    },
    list: () => lists().map(view),
    upload({ name, kind, csv, actor }) {
      if (!LIST_KINDS[kind]) throw new Error('Choose the kind of list.');
      const title = String(name ?? '').trim();
      if (title.length < 3 || title.length > 80) throw new Error('Give the list a name of 3 to 80 characters.');
      return save({ name: title, kind, source: 'upload', entries: parseUploadCsv(csv), actor });
    },
    remove(id, actor) {
      const gone = store.removeWatchlist(id);
      cache = null;
      if (gone) store.audit('watchlist_removed', { actor, detail: { name: gone.name, entries: gone.entries } });
      return !!gone;
    },
    download,
    /** Downloads any configured list older than a day; tries again hourly when a publisher is down. Returns whether anything changed. */
    async refresh() {
      if (now() - lastTry < 3_600_000) return false;
      lastTry = now();
      let changed = false;
      for (const key of sources) {
        const have = store.watchlists().find((l) => l.source === key);
        if (have && now() - have.loadedAt < DAY) continue;
        try {
          const r = await download(key);
          log(`loaded ${r.name}: ${r.entries} entries`);
          changed = true;
        } catch (error) {
          log(`could not refresh a watchlist: ${error.message}`);
        }
      }
      return changed;
    }
  };
}
