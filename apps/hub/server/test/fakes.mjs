// In-memory stand-ins for Fineract (as the ledger sees it), the compliance service and Keycloak.
import { randomUUID } from 'node:crypto';
import { CoreError } from '../../../compliance/server/core.mjs';

const fail = (status, message) => new CoreError(status, { defaultUserMessage: message }, 'fake');

export function fakeLedger(accounts) {
  const byId = new Map(accounts.map((a) => [a.id, { active: true, debitBlocked: false, currency: 'NGN', product: 'Xmylo Everyday Savings', officeId: 1, ...a }]));
  const postings = [];
  const charges = new Map();
  let seq = 100;
  const acc = (id) => {
    const a = byId.get(Number(id));
    if (!a) throw new Error(`no account ${id}`);
    return a;
  };
  return {
    postings,
    charges,
    accounts: byId,
    async lookup() {
      return {};
    },
    async account(id) {
      const a = acc(id);
      const due = [...charges.values()].filter((c) => c.accountId === a.id && c.state === 'due').reduce((s, c) => s + c.amount, 0);
      return { ...a, available: a.balance - due };
    },
    async findAccount(accountNo) {
      const a = [...byId.values()].find((x) => x.accountNo === accountNo);
      return a ? { id: a.id, accountNo: a.accountNo, clientId: a.clientId, clientName: a.clientName } : null;
    },
    async debit(id, { amount, reference }) {
      const a = acc(id);
      if (a.balance < amount) throw new Error('insufficient balance');
      a.balance -= amount;
      const tx = ++seq;
      postings.push({ tx, id: a.id, type: 'debit', amount, reference });
      return tx;
    },
    async credit(id, { amount, reference }) {
      const a = acc(id);
      a.balance += amount;
      const tx = ++seq;
      postings.push({ tx, id: a.id, type: 'credit', amount, reference });
      return tx;
    },
    async findDebit(_id, reference) {
      return postings.find((p) => p.type === 'debit' && p.reference === reference && !p.reversed)?.tx ?? null;
    },
    async reverse(id, tx) {
      const p = postings.find((x) => x.tx === tx);
      if (!p || p.reversed) throw new Error('nothing to reverse');
      p.reversed = true;
      acc(id).balance += p.type === 'debit' ? p.amount : -p.amount;
      postings.push({ tx: ++seq, id, type: 'reversal', of: tx, amount: p.amount });
    },
    async addFee(id, amount) {
      const c = ++seq;
      charges.set(c, { accountId: Number(id), amount, state: 'due' });
      return c;
    },
    async payFee(id, c, amount) {
      const ch = charges.get(c);
      acc(id).balance -= amount;
      ch.state = 'paid';
      postings.push({ tx: ++seq, id, type: 'fee', amount });
    },
    async dropFee(_id, c) {
      charges.get(c).state = 'dropped';
    },
    async transferWithin({ from, to, amount }) {
      acc(from.id).balance -= amount;
      acc(to.id).balance += amount;
      const tx = ++seq;
      postings.push({ tx, type: 'transfer', from: from.id, to: to.id, amount });
      return tx;
    }
  };
}

export function fakeCompliance({ tiers = {}, decision = 'allow', people = {}, cleared = new Set() } = {}) {
  const calls = [];
  return {
    calls,
    cleared,
    async assess(q) {
      calls.push(['assess', q]);
      if (decision !== 'allow') return { decision, message: 'Over your limit.', code: 'LIMIT' };
      return { decision: 'allow', assessmentId: randomUUID() };
    },
    async confirm(id) {
      calls.push(['confirm', id]);
      return { ok: true };
    },
    async release(id) {
      calls.push(['release', id]);
      return { ok: true };
    },
    async standing(clientId) {
      const tier = tiers[clientId] ?? 'Tier 1';
      return { tier, status: 'active', perTransfer: 50_000, daily: 50_000, maxBalance: tier === 'Tier 1' ? 300_000 : tier === 'Tier 2' ? 500_000 : null, usedToday: 0 };
    },
    async review(clientId) {
      calls.push(['review', clientId]);
      const gateOpen = !String(clientId).startsWith('9');
      if (gateOpen) cleared.add(Number(clientId));
      return { result: gateOpen ? 'Clear' : 'Needs review', gateOpen, tier: tiers[clientId] ?? 'Tier 1' };
    },
    async lookup(q) {
      calls.push(['lookup', q]);
      const p = people[q.bvn ?? q.nin];
      if (!p) return { ok: false, problems: [{ field: q.bvn ? 'bvn' : 'nin', message: 'No record for this number.' }], verified: [] };
      if (q.bvn && q.nin && people[q.nin] !== p) return { ok: false, problems: [{ field: 'nin', message: "Your BVN and NIN don't belong to the same person." }], verified: [] };
      return { ok: true, person: p, verified: [q.bvn && 'bvn', q.nin && 'nin'].filter(Boolean), match: q.bvn && q.nin ? 'match' : 'single' };
    },
    async event() {
      return { ok: true };
    }
  };
}

export function fakeKeycloak() {
  const users = new Map();
  return {
    users,
    async findUser(username) {
      return [...users.values()].find((u) => u.username === username) ?? null;
    },
    async emailTaken(email) {
      return [...users.values()].some((u) => u.email === email);
    },
    async createUser(u) {
      const id = randomUUID();
      users.set(id, { id, ...u, roles: [] });
      return id;
    },
    async setPassword(id, password) {
      users.get(id).password = password;
    },
    async addRealmRole(id, role) {
      users.get(id).roles.push(role);
    },
    async setEnabled(id, enabled) {
      users.get(id).enabled = enabled;
    },
    async deleteUser(id) {
      users.delete(id);
    }
  };
}

export function fakeNotifier() {
  const sent = [];
  return {
    sent,
    async email(to, subject, text) {
      sent.push({ via: 'email', to, subject, text });
    },
    async sms(phone, text) {
      sent.push({ via: 'sms', to: phone, text });
    },
    lastCode: () => /(\d{6}) is your/.exec(sent.filter((s) => s.via === 'sms').at(-1)?.text ?? '')?.[1]
  };
}

/**
 * Just enough of Fineract's REST API for onboarding and mandates: clients, identifiers, notes, datatables,
 * savings accounts, users, search and documents.
 */
export function fakeCore() {
  const s = { clients: new Map(), identifiers: [], tables: new Map(), savings: new Map(), users: [], notes: [], documents: [] };
  let next = 1;
  const accNo = () => String(100000000 + next).padStart(9, '0');
  const date = (v) => (v ? v.split('-').map(Number) : null);
  const get = async (path) => {
    const [p, q = ''] = path.split('?');
    const params = new URLSearchParams(q);
    let m;
    if (p === 'clients/template') return { genderOptions: [{ id: 22, name: 'Male' }, { id: 23, name: 'Female' }] };
    if (p === 'offices') return [{ id: 1, name: 'Head Office', externalId: 'XMY-HO' }];
    if (p === 'savingsproducts') return [{ id: 1, name: 'Xmylo Everyday Savings' }, { id: 3, name: 'Xmylo Kids Savings' }, { id: 4, name: 'Xmylo Current Account' }];
    if (p === 'codes') return [{ id: 1, name: 'Customer Identifier' }];
    if (p === 'codes/1/codevalues') return [{ id: 101, name: 'BVN' }, { id: 102, name: 'NIN' }, { id: 103, name: 'International passport' }];
    if (p === 'roles') return [{ id: 7, name: 'Self Service User' }];
    if (p === 'search') {
      const query = params.get('query');
      if (params.get('resource') === 'clientIdentifiers') {
        return s.identifiers.filter((i) => i.documentKey === query).map((i) => ({ entityType: 'CLIENTIDENTIFIER', parentId: i.clientId, parentName: s.clients.get(i.clientId).displayName }));
      }
      return [];
    }
    if ((m = /^clients\/(\d+)$/.exec(p))) {
      const c = s.clients.get(Number(m[1]));
      if (!c) throw fail(404, 'not found');
      return c;
    }
    if ((m = /^clients\/(\d+)\/identifiers$/.exec(p))) return s.identifiers.filter((i) => i.clientId === Number(m[1])).map((i) => ({ documentType: { name: i.type }, documentKey: i.documentKey, status: 'Active' }));
    if ((m = /^clients\/(\d+)\/documents$/.exec(p))) return s.documents.filter((d) => d.clientId === Number(m[1]));
    if ((m = /^datatables\/(\w+)\/(\d+)$/.exec(p))) return s.tables.has(`${m[1]}/${m[2]}`) ? [s.tables.get(`${m[1]}/${m[2]}`)] : [];
    if ((m = /^savingsaccounts\/(\d+)$/.exec(p))) return s.savings.get(Number(m[1]));
    throw new Error(`fake core: GET ${path} not handled`);
  };
  const post = async (path, body = {}) => {
    const [p, q = ''] = path.split('?');
    const command = new URLSearchParams(q).get('command');
    let m;
    if (p === 'clients') {
      const id = next++;
      const displayName = body.fullname ?? [body.firstname, body.middlename, body.lastname].filter(Boolean).join(' ');
      if (body.mobileNo && [...s.clients.values()].some((c) => c.mobileNo === body.mobileNo)) {
        throw fail(403, 'Client with mobileNo already exists');
      }
      s.clients.set(id, { id, displayName, firstname: body.firstname, lastname: body.lastname ?? body.fullname, legalFormId: body.legalFormId, dateOfBirth: date(body.dateOfBirth), genderId: body.genderId, mobileNo: body.mobileNo, emailAddress: body.emailAddress, officeId: body.officeId, active: false, externalId: body.externalId });
      return { clientId: id, resourceId: id };
    }
    if ((m = /^clients\/(\d+)$/.exec(p)) && command === 'activate') {
      const id = Number(m[1]);
      const tbl = s.tables.get(`xmylo_compliance_clearance/${id}`);
      if (!tbl) throw fail(403, 'clearance missing');
      s.clients.get(id).active = true;
      return { resourceId: id };
    }
    if ((m = /^clients\/(\d+)\/identifiers$/.exec(p))) {
      const type = { 101: 'BVN', 102: 'NIN', 103: 'International passport' }[body.documentTypeId];
      if (s.identifiers.some((i) => i.type === type && i.documentKey === body.documentKey)) throw fail(403, 'duplicate identifier');
      s.identifiers.push({ clientId: Number(m[1]), type, documentKey: body.documentKey });
      return { resourceId: s.identifiers.length };
    }
    if ((m = /^clients\/(\d+)\/notes$/.exec(p))) {
      s.notes.push({ clientId: Number(m[1]), note: body.note });
      return { resourceId: s.notes.length };
    }
    if ((m = /^datatables\/(\w+)\/(\d+)$/.exec(p))) {
      const key = `${m[1]}/${m[2]}`;
      if (s.tables.has(key)) throw fail(403, 'row exists');
      const { locale: _l, dateFormat: _d, dateTimeFormat: _t, ...row } = body;
      s.tables.set(key, row);
      return { resourceId: Number(m[2]) };
    }
    if (p === 'savingsaccounts') {
      const id = next++;
      const client = s.clients.get(body.clientId);
      s.savings.set(id, { id, accountNo: accNo(), clientId: body.clientId, clientName: client.displayName, productId: body.productId, status: { active: false } });
      return { savingsId: id, resourceId: id };
    }
    if ((m = /^savingsaccounts\/(\d+)$/.exec(p))) {
      const a = s.savings.get(Number(m[1]));
      if (command === 'activate') a.status = { active: true };
      return { resourceId: a.id };
    }
    if (p === 'users') {
      s.users.push(body);
      return { resourceId: s.users.length };
    }
    throw new Error(`fake core: POST ${path} not handled`);
  };
  const put = async (path, body) => {
    const m = /^datatables\/(\w+)\/(\d+)$/.exec(path);
    const key = m && `${m[1]}/${m[2]}`;
    if (!m || !s.tables.has(key)) throw fail(404, 'no row');
    const { locale: _l, dateFormat: _d, dateTimeFormat: _t, ...row } = body;
    s.tables.set(key, { ...s.tables.get(key), ...row });
    return {};
  };
  const upload = async (path, fields, file) => {
    const m = /^clients\/(\d+)\/documents$/.exec(path);
    s.documents.push({ clientId: Number(m[1]), name: fields.name, fileName: file.filename, size: file.data.length });
    return { resourceId: s.documents.length };
  };
  return { state: s, get, post, put, upload, delete: async () => ({}) };
}
