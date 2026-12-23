import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createKorapayIdentity, createPrembly, createSimulator, isoDate, nameSimilarity, namesAgree, normaliseScreening, ProviderError } from './providers.mjs';

const KEY = 'test_sk_0123456789';

/** A fetch that answers from a list of [status, body] in turn and records what it was sent. */
function scripted(answers) {
  const sent = [];
  const fetchImpl = async (url, init) => {
    sent.push({ url: String(url), headers: init.headers, body: JSON.parse(init.body) });
    const next = answers.shift();
    if (next instanceof Error) throw next;
    const [status, body] = next;
    return { status, ok: status >= 200 && status < 300, json: async () => body };
  };
  return { sent, fetchImpl, sleep: async () => {} };
}

test('names and dates', () => {
  assert.equal(nameSimilarity('Ada Peptest', 'PEPTEST ada'), 100);
  assert.equal(nameSimilarity('Adaeze Okafor', 'Ada Peptest'), 0);
  assert.equal(nameSimilarity('Bako Sanctiontest Musa', 'Bako Sanctiontest'), 67);
  assert.ok(namesAgree({ firstName: 'OKAFOR', middleName: 'Chioma', lastName: 'Adaeze' }, { firstName: 'Adaeze', lastName: 'Okafor' }));
  assert.ok(!namesAgree({ firstName: 'Adaeze', lastName: 'Okoro' }, { firstName: 'Adaeze', lastName: 'Okafor' }));
  assert.equal(isoDate('01-Jan-2000'), '2000-01-01');
  assert.equal(isoDate('17/04/1991'), '1991-04-17');
  assert.equal(isoDate([1991, 4, 17]), '1991-04-17');
  assert.equal(isoDate('1991-04-17T00:00:00Z'), '1991-04-17');
  assert.equal(isoDate('not a date'), null);
});

test('Prembly screening: request shape and both documented answer shapes', async () => {
  const s = scripted([
    [200, { status: true, response_code: '00', verification: { reference: 'REF-1' }, data: { name: { pep: [{ name: 'A Person', percentage_name_match: 93.33, source: 'PEP list' }], sanction: [] }, screening_result: { risk_rank: 'HIGH', final_risk_score: 90 } } }],
    [200, { status: true, response_code: '00', data: { rule_evaluation: { risk_rank: 'LOW' }, results: { sanctions: [], pep: [] } } }]
  ]);
  const p = createPrembly({ apiKey: KEY, ...s });
  assert.equal(p.mode, 'sandbox');
  const r = await p.screen({ firstName: 'Ada', middleName: 'N', lastName: 'Okafor', dateOfBirth: '1991-04-17', gender: 'Female' });
  assert.equal(s.sent[0].url, 'https://api.prembly.com/api/v1/verification/aml-screening/');
  assert.equal(s.sent[0].headers['X-API-Key'], KEY);
  assert.deepEqual(s.sent[0].body, { first_name: 'Ada', last_name: 'Okafor', other_name: 'N', dob: '1991-04-17', gender: 'Female', check_type: ['sanction', 'pep'], media_search: false });
  assert.equal(r.reference, 'REF-1');
  assert.deepEqual(r.pep, [{ name: 'A Person', score: 93.33, source: 'PEP list', details: null }]);
  assert.deepEqual(r.sanctions, []);
  assert.equal(r.riskRank, 'HIGH');
  const clean = await p.screen({ firstName: 'Ada', lastName: 'Okafor' });
  assert.deepEqual([clean.pep, clean.sanctions, clean.riskRank], [[], [], 'LOW']);
});

test('Prembly identity answers: found, watch-listed, not found', async () => {
  const s = scripted([
    [200, { response_code: '00', data: { firstName: 'ADAEZE', lastName: 'OKAFOR', dateOfBirth: '17-Apr-1991', watchListed: 'False' } }],
    [200, { response_code: '00', data: { firstName: 'X', lastName: 'Y', watchListed: 'True' } }],
    [200, { response_code: '07', data: {} }],
    [200, { response_code: '01', detail: 'not found' }]
  ]);
  const p = createPrembly({ apiKey: KEY, ...s });
  const found = await p.verifyBvn('22212345601');
  assert.equal(s.sent[0].url, 'https://api.prembly.com/api/v1/verification/api/bvn/');
  assert.deepEqual(s.sent[0].body, { number: '22212345601' });
  assert.equal(found.status, 'found');
  assert.equal(found.dateOfBirth, '1991-04-17');
  assert.equal((await p.verifyBvn('1')).status, 'watchlisted');
  assert.equal((await p.verifyBvn('2')).status, 'watchlisted');
  assert.equal((await p.verifyNin('3')).status, 'not_found');
  assert.equal(s.sent[3].url, 'https://api.prembly.com/api/v1/verification/api/nin_basic/');
});

test('Prembly errors: retries what can be retried, stops on what cannot', async () => {
  const s = scripted([
    [429, { status: false, errors: { code: 'throttled', wait_seconds: 3 } }],
    [200, { response_code: '02' }],
    [200, { response_code: '00', data: { pep: [], sanction: [] } }]
  ]);
  const waits = [];
  const p = createPrembly({ apiKey: KEY, fetchImpl: s.fetchImpl, sleep: async (ms) => waits.push(ms) });
  await p.screen({ firstName: 'A', lastName: 'B' });
  assert.deepEqual(waits, [3000, 4000]);

  for (const [answer, code] of [
    [[401, {}], 'auth'],
    [[403, {}], 'forbidden'],
    [[402, {}], 'wallet'],
    [[400, { response_code: '04' }], 'wallet'],
    [[400, { response_code: '05', detail: 'first_name is required' }], 'invalid']
  ]) {
    const one = scripted([answer]);
    await assert.rejects(createPrembly({ apiKey: KEY, ...one }).screen({ firstName: 'A', lastName: 'B' }), (e) => e instanceof ProviderError && e.code === code && !e.retryable);
    assert.equal(one.sent.length, 1, `no retry for ${code}`);
  }
  const down = scripted([new Error('ECONNRESET'), new Error('ECONNRESET'), new Error('ECONNRESET')]);
  await assert.rejects(createPrembly({ apiKey: KEY, ...down }).verifyBvn('1'), (e) => e.retryable && e.code === 'network');
  assert.equal(down.sent.length, 3);
});

test('Prembly refuses public keys and reads scores given as fractions', () => {
  assert.throws(() => createPrembly({ apiKey: 'live_pk_abc' }), /secret key/);
  assert.equal(createPrembly({ apiKey: 'live_sk_abc' }).mode, 'live');
  assert.equal(normaliseScreening({ data: { sanctions: [{ full_name: 'Z', score: 0.91 }] } }).sanctions[0].score, 91);
  assert.equal(normaliseScreening({ data: { sanctions: [{ name: 'No score' }] } }).sanctions[0].score, 100);
});

test('simulator', async () => {
  const sim = createSimulator();
  assert.equal((await sim.screen({ firstName: 'Ada', lastName: 'Peptest' })).pep.length, 1);
  assert.equal((await sim.screen({ firstName: 'Adaeze', lastName: 'Okafor' })).pep.length, 0);
  // A number the simulator doesn't list belongs to whoever the bank says it does (customers keyed in by staff).
  assert.equal((await sim.verifyNin('70098765432', { firstName: 'A', lastName: 'B' })).firstName, 'A');
  // Listed people come back with their own details, for auto-fill.
  const bvn = await sim.verifyBvn('22233344401');
  assert.deepEqual([bvn.firstName, bvn.middleName, bvn.lastName, bvn.dateOfBirth, bvn.gender, bvn.phone], ['Chinedu', 'Emeka', 'Obi', '1990-03-21', 'Male', '08031110401']);
  // A BVN used as a NIN is not found.
  assert.equal((await sim.verifyNin('22233344401')).status, 'not_found');
  // Unlisted numbers that end the same way are the same made-up person.
  const a = await sim.verifyBvn('22255500017');
  const b = await sim.verifyNin('70055500017');
  assert.deepEqual([a.firstName, a.lastName, a.dateOfBirth], [b.firstName, b.lastName, b.dateOfBirth]);
});

test('Korapay identity: maps the record, not found, key errors', async () => {
  const calls = [];
  const answer = (status, body) => async (url, init) => {
    calls.push({ url: String(url), init });
    return new Response(JSON.stringify(body), { status, headers: { 'Content-Type': 'application/json' } });
  };
  const found = createKorapayIdentity({ secretKey: 'sk_test_x', fetchImpl: answer(200, { status: true, data: { first_name: 'Trevor', middle_name: null, last_name: 'Mandela', date_of_birth: '1989-07-08', phone_number: '08031234567', gender: 'male' } }) });
  const r = await found.verifyBvn('22222222222');
  assert.deepEqual([r.status, r.firstName, r.lastName, r.dateOfBirth, r.gender, r.phone], ['found', 'Trevor', 'Mandela', '1989-07-08', 'Male', '08031234567']);
  assert.equal(calls[0].url, 'https://api.korapay.com/merchant/api/v1/identities/ng/bvn');
  assert.equal(calls[0].init.headers.Authorization, 'Bearer sk_test_x');
  assert.deepEqual(JSON.parse(calls[0].init.body), { id: '22222222222', verification_consent: true });
  const missing = createKorapayIdentity({ secretKey: 'sk_test_x', fetchImpl: answer(404, { status: false, message: 'NIN not found' }) });
  assert.equal((await missing.verifyNin('00000000000')).status, 'not_found');
  const refused = createKorapayIdentity({ secretKey: 'sk_test_x', fetchImpl: answer(401, { status: false }) });
  await assert.rejects(refused.verifyNin('55555555555'), (e) => e instanceof ProviderError && e.code === 'auth');
  assert.throws(() => createKorapayIdentity({ secretKey: 'pk_test_x' }), /public key/);
});
