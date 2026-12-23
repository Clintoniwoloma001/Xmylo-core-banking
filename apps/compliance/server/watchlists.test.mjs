import { test } from 'node:test';
import assert from 'node:assert/strict';
import { openStore } from './store.mjs';
import { ProviderError, createSimulator } from './providers.mjs';
import { createDojah, createQoreId } from './providers-ng.mjs';
import { createChain } from './provider-chain.mjs';
import { buildIndex, createWatchlists, parseOfacCsv, parseUnXml, parseUploadCsv, searchIndex } from './watchlists.mjs';

const answer = (status, body) => new Response(JSON.stringify(body), { status, headers: { 'Content-Type': 'application/json' } });
const down = { name: 'Down', mode: 'live', screen: async () => { throw new ProviderError('no answer', { retryable: true }); } };

test('reads the UN list, the OFAC list and uploaded files', () => {
  const un = parseUnXml(`<CONSOLIDATED_LIST><INDIVIDUALS><INDIVIDUAL><DATAID>1</DATAID><FIRST_NAME>TESTY</FIRST_NAME><SECOND_NAME>MC&amp;TEST</SECOND_NAME><REFERENCE_NUMBER>XXi.1</REFERENCE_NUMBER>
    <INDIVIDUAL_ALIAS><QUALITY>Good</QUALITY><ALIAS_NAME>Tester One</ALIAS_NAME></INDIVIDUAL_ALIAS><INDIVIDUAL_DATE_OF_BIRTH><TYPE_OF_DATE>EXACT</TYPE_OF_DATE><DATE>1970-01-02</DATE></INDIVIDUAL_DATE_OF_BIRTH></INDIVIDUAL></INDIVIDUALS>
    <ENTITIES><ENTITY><FIRST_NAME>Fake Trading Co</FIRST_NAME></ENTITY></ENTITIES></CONSOLIDATED_LIST>`);
  assert.equal(un.length, 2);
  assert.deepEqual([un[0].name, un[0].aliases, un[0].dateOfBirth, un[0].reference], ['TESTY MC&TEST', ['Tester One'], '1970-01-02', 'XXi.1']);
  const ofac = parseOfacCsv(`36,"AEROFAKE",-0- ,"CUBA",-0- ,-0- ,-0- ,-0- ,-0- ,-0- ,-0- ,-0- \n99,"SAMPLE, John Q",individual,"SDGT",-0- ,-0- ,-0- ,-0- ,-0- ,-0- ,-0- ,"DOB 03 Feb 1961; a.k.a. 'EXAMPLE, J'."\n100,"SHIPPY",vessel,"X",,,,,,,,\n`);
  assert.deepEqual(ofac.map((e) => [e.name, e.dateOfBirth]), [['AEROFAKE', null], ['John Q SAMPLE', '1961-02-03']]);
  const up = parseUploadCsv('Full Name,Aliases,DOB,Position\r\n"Doe, Jane",JD; Janey,1980-05-06,"Commissioner, ""Works"""\r\n');
  assert.deepEqual([up[0].name, up[0].aliases, up[0].dateOfBirth, up[0].details], ['Doe, Jane', ['JD', 'Janey'], '1980-05-06', 'Commissioner, "Works"']);
  assert.throws(() => parseUploadCsv('foo,bar\n1,2'), /"name" column/);
});

test('matching tolerates spelling and order, and uses the date of birth', () => {
  const index = buildIndex([{ name: 'Muhammad Testfamily Example', aliases: [], dateOfBirth: '1970-01-02' }]);
  const score = (firstName, lastName, dateOfBirth = null) => searchIndex(index, { firstName, lastName, dateOfBirth }, 0)[0]?.score ?? 0;
  assert.ok(score('Mohammed', 'Testfamily Example') >= 80);
  assert.ok(score('Testfamily', 'Muhammad') >= 80, 'two of three parts');
  assert.ok(score('Testfamily', 'Muhammad', '1995-01-01') < 80, 'someone born 25 years later');
  assert.equal(score('Muhammad', 'Unrelated'), 0, 'one shared part is not a match');
});

test("the bank's lists come first; the provider backs up what is missing", async () => {
  const store = openStore({ file: ':memory:', dataKey: 'k'.repeat(40) });
  let asked = 0;
  const sim = createSimulator();
  const backup = { name: 'Backup', screen: async (p) => (asked++, { ...(await sim.screen(p)), provider: 'Backup' }) };
  const w = createWatchlists({ store, backup });
  const person = { firstName: 'Listed', lastName: 'Samplename' };
  await w.screen(person);
  assert.equal(asked, 1, 'no lists yet: the provider answers');
  w.upload({ name: 'Nigeria Sanctions List', kind: 'sanction', csv: 'name\nListed Samplename', actor: 'officer' });
  const both = await w.screen(person);
  assert.equal(asked, 2, 'no PEP list yet: the provider still answers for PEP');
  assert.equal(both.sanctions[0].score, 100);
  w.upload({ name: 'PEP list', kind: 'pep', csv: 'name\nSomeone Else', actor: 'officer' });
  const own = await w.screen(person);
  assert.equal(asked, 2, 'both lists loaded: no paid call');
  assert.equal(own.sanctions.length, 1);
  await createWatchlists({ store, backup: down, mode: 'both' }).screen(person); // lists cover it, so an outage is survivable
  store.removeWatchlist(store.watchlists().find((l) => l.kind === 'pep').id);
  await assert.rejects(createWatchlists({ store, backup: down }).screen(person), ProviderError, 'PEP unanswered: never reported as clear');
});

test('a provider that fails is passed over; a real answer is final', async () => {
  const sim = createSimulator();
  const calls = [];
  const p = (name, fn) => ({ ...sim, name, mode: 'live', verifyBvn: async () => (calls.push(name), fn()) });
  const broken = p('A', () => { throw new ProviderError('down', { retryable: true }); });
  const none = p('B', () => ({ status: 'not_found' }));
  const other = p('C', () => ({ status: 'found' }));
  const chain = createChain({ identity: [broken, none, other], screening: [sim], restMs: 60_000 });
  assert.deepEqual(await chain.verifyBvn('22222222222'), { status: 'not_found', provider: 'B' });
  await chain.verifyBvn('22222222222');
  assert.deepEqual(calls, ['A', 'B', 'B'], 'A rests after failing');
  assert.equal(chain.health().find((h) => h.provider === 'A').lastError, 'down');
});

test('QoreID and Dojah answers are read as documented', async () => {
  const sent = [];
  const qore = createQoreId({ clientId: 'c', secret: 's', fetchImpl: async (url, o) => {
    sent.push([String(url), JSON.parse(o.body), o.headers.Authorization]);
    if (String(url).endsWith('/token')) return answer(200, { accessToken: 'T', expiresIn: 3600 });
    if (/face-verification/.test(url)) return answer(200, { id: 5, summary: { face_verification_check: { match: true, match_score: 91.2 } } });
    return answer(200, { id: 1, firstname: 'ADA', lastname: 'OBI', birthdate: '02-03-1990', gender: 'f', phone: '2348030000001', residence: { address1: '1 Road', lga: 'Ikeja', state: 'Lagos' } });
  } });
  const nin = await qore.verifyNin('70000000001', { firstName: 'Ada', lastName: 'Obi' });
  assert.deepEqual([nin.status, nin.dateOfBirth, nin.phone, nin.address], ['found', '1990-03-02', '08030000001', { line: '1 Road', city: 'Ikeja', state: 'Lagos' }]);
  assert.equal((await qore.matchFace('bvn', '22200000001', 'data:image/png;base64,QUJD')).match, true);
  assert.equal(sent.filter(([u]) => u.endsWith('/token')).length, 1, 'the token is reused');
  assert.equal(sent.at(-1)[1].photoBase64, 'QUJD');

  const dojah = createDojah({ appId: 'a', secretKey: 'k', fetchImpl: async (url) =>
    /liveness/.test(url) ? answer(200, { entity: { face: { face_detected: true }, liveness: { liveness_check: false, liveness_probability: 20 } } })
      : /screening/.test(url) ? answer(200, { entity: { entity_id: 'e', results: [{ source_type: 'PEP', name: ['X Y'], match_strength: 'confirmed' }] } })
        : answer(424, { error: 'upstream' }) });
  assert.equal((await dojah.liveness('QUJD')).live, false);
  assert.equal((await dojah.screen({ firstName: 'X', lastName: 'Y' })).pep[0].score, 100);
  await assert.rejects(dojah.verifyBvn('22200000001'), (e) => e.retryable === true);
});
