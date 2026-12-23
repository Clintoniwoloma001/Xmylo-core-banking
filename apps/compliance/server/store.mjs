// The compliance service's own records, in SQLite (node:sqlite). Personal details (identity answers, screening
// results, case details and notes, regulatory reports) are encrypted with the bank's data key (AES-256-GCM):
//  - customers: the latest screening outcome per Fineract client, and what was written back to Fineract;
//  - identity_checks: BVN / NIN answers, keyed by an HMAC of the number (the number itself is not stored),
//    so the same ID is not paid for twice;
//  - transfers: internet banking transfers this service approved, for daily limits and velocity checks;
//  - events: an append-only audit log. Each entry carries an HMAC over the previous entry's, so editing,
//    removing or reordering entries is detected by verifyAudit() without the key leaving the server.
import { DatabaseSync } from 'node:sqlite';
import { createCipheriv, createDecipheriv, createHmac, randomBytes } from 'node:crypto';

const GENESIS = '0'.repeat(64);

/** @param {{ file: string, dataKey: string, now?: () => number }} options  file may be ':memory:' */
export function openStore({ file, dataKey, now = () => Date.now() }) {
  if (typeof dataKey !== 'string' || dataKey.length < 32) throw new Error('XMYLO_COMPLIANCE_DATA_KEY must be at least 32 characters.');
  const db = new DatabaseSync(file);
  db.exec(`
    PRAGMA journal_mode = WAL;
    PRAGMA busy_timeout = 5000;
    CREATE TABLE IF NOT EXISTS customers (
      client_id    INTEGER PRIMARY KEY,
      state        TEXT NOT NULL,
      next_due_at  INTEGER NOT NULL,
      updated_at   INTEGER NOT NULL
    ) STRICT;
    CREATE TABLE IF NOT EXISTS identity_checks (
      key        TEXT PRIMARY KEY,
      type       TEXT NOT NULL,
      answer     TEXT NOT NULL,
      checked_at INTEGER NOT NULL
    ) STRICT;
    CREATE TABLE IF NOT EXISTS transfers (
      id            TEXT PRIMARY KEY,
      client_id     INTEGER NOT NULL,
      to_client_id  INTEGER,
      to_account_id INTEGER,
      amount_kobo   INTEGER NOT NULL,
      status        TEXT NOT NULL,
      flags         TEXT NOT NULL,
      reference     TEXT,
      created_at    INTEGER NOT NULL,
      expires_at    INTEGER NOT NULL
    ) STRICT;
    CREATE INDEX IF NOT EXISTS transfers_by_client ON transfers (client_id, created_at);
    CREATE TABLE IF NOT EXISTS watchlists (
      id        INTEGER PRIMARY KEY,
      name      TEXT NOT NULL,
      kind      TEXT NOT NULL,
      source    TEXT NOT NULL,
      entries   INTEGER NOT NULL,
      loaded_at INTEGER NOT NULL
    ) STRICT;
    CREATE TABLE IF NOT EXISTS watchlist_entries (
      list_id INTEGER NOT NULL,
      entry   TEXT NOT NULL
    ) STRICT;
    CREATE INDEX IF NOT EXISTS watchlist_entries_by_list ON watchlist_entries (list_id);
    CREATE TABLE IF NOT EXISTS liveness (
      id          TEXT PRIMARY KEY,
      client_id   INTEGER,
      purpose     TEXT NOT NULL,
      amount_kobo INTEGER NOT NULL,
      status      TEXT NOT NULL,
      provider    TEXT,
      created_at  INTEGER NOT NULL,
      expires_at  INTEGER NOT NULL
    ) STRICT;
    CREATE INDEX IF NOT EXISTS liveness_by_client ON liveness (client_id, created_at);
    CREATE TABLE IF NOT EXISTS controls (
      client_id  INTEGER PRIMARY KEY,
      settings   TEXT NOT NULL,
      updated_at INTEGER NOT NULL
    ) STRICT;
    CREATE TABLE IF NOT EXISTS cases (
      id         INTEGER PRIMARY KEY,
      kind       TEXT NOT NULL,
      open_key   TEXT UNIQUE,
      client_id  INTEGER,
      status     TEXT NOT NULL,
      title      TEXT NOT NULL,
      detail     TEXT NOT NULL,
      assignee   TEXT,
      due_at     INTEGER,
      created_at INTEGER NOT NULL,
      updated_at INTEGER NOT NULL
    ) STRICT;
    CREATE TABLE IF NOT EXISTS case_notes (
      case_id INTEGER NOT NULL,
      at      INTEGER NOT NULL,
      actor   TEXT,
      note    TEXT NOT NULL
    ) STRICT;
    CREATE INDEX IF NOT EXISTS case_notes_by_case ON case_notes (case_id, at);
    CREATE TABLE IF NOT EXISTS reports (
      id          INTEGER PRIMARY KEY,
      kind        TEXT NOT NULL,
      case_id     INTEGER,
      client_id   INTEGER NOT NULL,
      status      TEXT NOT NULL,
      content     TEXT NOT NULL,
      prepared_by TEXT NOT NULL,
      approved_by TEXT,
      filed_ref   TEXT,
      due_at      INTEGER NOT NULL,
      created_at  INTEGER NOT NULL,
      updated_at  INTEGER NOT NULL
    ) STRICT;
    CREATE TABLE IF NOT EXISTS events (
      seq       INTEGER PRIMARY KEY,
      at        INTEGER NOT NULL,
      type      TEXT NOT NULL,
      actor     TEXT,
      client_id INTEGER,
      detail    TEXT NOT NULL,
      prev_hash TEXT NOT NULL,
      hash      TEXT NOT NULL
    ) STRICT;
  `);

  const mac = (...parts) => createHmac('sha256', dataKey).update(parts.join('\u001f')).digest('hex');
  const sealKey = createHmac('sha256', dataKey).update('xmylo-compliance:encryption').digest();
  const seal = (value) => {
    const iv = randomBytes(12);
    const c = createCipheriv('aes-256-gcm', sealKey, iv);
    const body = Buffer.concat([c.update(JSON.stringify(value), 'utf8'), c.final()]);
    return `e1:${Buffer.concat([iv, c.getAuthTag(), body]).toString('base64')}`;
  };
  const unseal = (text) => {
    if (!text.startsWith('e1:')) throw new Error('A compliance record is not encrypted.');
    const raw = Buffer.from(text.slice(3), 'base64');
    const d = createDecipheriv('aes-256-gcm', sealKey, raw.subarray(0, 12));
    d.setAuthTag(raw.subarray(12, 28));
    return JSON.parse(Buffer.concat([d.update(raw.subarray(28)), d.final()]).toString('utf8'));
  };
  const entryHash = (prev, e) => mac(prev, e.seq, e.at, e.type, e.actor ?? '', e.client_id ?? '', e.detail);

  const q = {
    customer: db.prepare('SELECT state FROM customers WHERE client_id = ?'),
    putCustomer: db.prepare(`INSERT INTO customers (client_id, state, next_due_at, updated_at) VALUES (?, ?, ?, ?)
      ON CONFLICT (client_id) DO UPDATE SET state = excluded.state, next_due_at = excluded.next_due_at, updated_at = excluded.updated_at`),
    identity: db.prepare('SELECT answer, checked_at FROM identity_checks WHERE key = ?'),
    putIdentity: db.prepare(`INSERT INTO identity_checks (key, type, answer, checked_at) VALUES (?, ?, ?, ?)
      ON CONFLICT (key) DO UPDATE SET answer = excluded.answer, checked_at = excluded.checked_at`),
    reserve: db.prepare(`INSERT INTO transfers (id, client_id, to_client_id, to_account_id, amount_kobo, status, flags, created_at, expires_at)
      VALUES (?, ?, ?, ?, ?, 'reserved', ?, ?, ?)`),
    transfer: db.prepare('SELECT * FROM transfers WHERE id = ?'),
    confirm: db.prepare(`UPDATE transfers SET status = 'confirmed', reference = ? WHERE id = ? AND status = 'reserved' RETURNING *`),
    release: db.prepare(`UPDATE transfers SET status = 'released' WHERE id = ? AND status = 'reserved' RETURNING id`),
    used: db.prepare(`SELECT COALESCE(SUM(amount_kobo), 0) AS kobo, COUNT(*) AS n FROM transfers
      WHERE client_id = ? AND created_at >= ? AND (status = 'confirmed' OR (status = 'reserved' AND expires_at > ?))`),
    usedTo: db.prepare(`SELECT COALESCE(SUM(amount_kobo), 0) AS kobo FROM transfers
      WHERE client_id = ? AND to_account_id = ? AND created_at >= ? AND (status = 'confirmed' OR (status = 'reserved' AND expires_at > ?))`),
    last: db.prepare('SELECT seq, hash FROM events ORDER BY seq DESC LIMIT 1'),
    append: db.prepare('INSERT INTO events (seq, at, type, actor, client_id, detail, prev_hash, hash) VALUES (?, ?, ?, ?, ?, ?, ?, ?)'),
    all: db.prepare('SELECT * FROM events ORDER BY seq'),
    recent: db.prepare('SELECT seq, at, type, actor, client_id, detail FROM events WHERE (? IS NULL OR client_id = ?) ORDER BY seq DESC LIMIT ?')
  };

  const transaction = (fn) => {
    db.exec('BEGIN IMMEDIATE');
    try {
      const out = fn();
      db.exec('COMMIT');
      return out;
    } catch (error) {
      db.exec('ROLLBACK');
      throw error;
    }
  };

  // Records written before encryption was added are sealed once, here.
  if (Number(db.prepare('PRAGMA user_version').get().user_version) < 1) {
    transaction(() => {
      for (const [table, column, json] of [['customers', 'state', true], ['identity_checks', 'answer', true], ['cases', 'detail', true], ['reports', 'content', true], ['case_notes', 'note', false]]) {
        const put = db.prepare(`UPDATE ${table} SET ${column} = ? WHERE rowid = ?`);
        for (const r of db.prepare(`SELECT rowid AS id, ${column} AS v FROM ${table}`).all()) if (!r.v.startsWith('e1:')) put.run(seal(json ? JSON.parse(r.v) : r.v), r.id);
      }
      db.exec('PRAGMA user_version = 1');
    });
    db.exec('VACUUM'); // so the unencrypted text does not stay behind in free pages
    db.exec('PRAGMA wal_checkpoint(TRUNCATE)');
  }

  const day = (t) => (t ? new Date(t).toISOString() : null);
  const caseView = (r) => ({ id: r.id, kind: r.kind, clientId: r.client_id, status: r.status, title: r.title, detail: unseal(r.detail), assignee: r.assignee, dueAt: day(r.due_at), overdue: !!r.due_at && r.status !== 'closed' && r.due_at < now(), createdAt: day(r.created_at), updatedAt: day(r.updated_at) });
  const reportView = (r) => r && { id: r.id, kind: r.kind, caseId: r.case_id, clientId: r.client_id, status: r.status, content: unseal(r.content), preparedBy: r.prepared_by, approvedBy: r.approved_by, filedRef: r.filed_ref, dueAt: day(r.due_at), overdue: r.status !== 'filed' && r.due_at < now(), createdAt: day(r.created_at) };

  return {
    /** The saved state for a client, or null. */
    customer(clientId) {
      const row = q.customer.get(clientId);
      return row ? unseal(row.state) : null;
    },
    saveCustomer(clientId, state) {
      q.putCustomer.run(clientId, seal(state), state.nextDueAt ?? 0, now());
    },

    /** A stable, keyed fingerprint of an ID number: lets the service notice a changed number without storing it. */
    idKey: (type, number) => mac('id', type, number),
    identity(key) {
      const row = q.identity.get(key);
      return row ? { answer: unseal(row.answer), checkedAt: row.checked_at } : null;
    },
    saveIdentity(key, type, answer) {
      q.putIdentity.run(key, type, seal(answer), now());
    },
    fingerprint: (...parts) => mac('fp', ...parts),

    // -------- transfers

    reserve({ id, clientId, toClientId, toAccountId, amountKobo, flags, ttlMs }) {
      const t = now();
      q.reserve.run(id, clientId, toClientId ?? null, toAccountId ?? null, amountKobo, JSON.stringify(flags ?? []), t, t + ttlMs);
    },
    transfer: (id) => q.transfer.get(id) ?? null,
    /** Marks a reserved transfer as sent. Returns the row, or null when it was not reserved (unknown, released or already confirmed). */
    confirm(id, reference) {
      return q.confirm.get(reference ?? null, id) ?? null;
    },
    release: (id) => !!q.release.get(id),
    /** { kobo, count } sent or reserved by a client since a time. */
    usedSince(clientId, since) {
      const row = q.used.get(clientId, since, now());
      return { kobo: Number(row.kobo), count: Number(row.n) };
    },
    usedToAccountSince(clientId, toAccountId, since) {
      return Number(q.usedTo.get(clientId, toAccountId, since, now()).kobo);
    },

    // -------- the bank's own watchlists

    watchlists: () => db.prepare('SELECT * FROM watchlists ORDER BY kind, name').all().map((l) => ({ id: l.id, name: l.name, kind: l.kind, source: l.source, entries: l.entries, loadedAt: l.loaded_at })),
    watchlistEntries: (id) => db.prepare('SELECT entry FROM watchlist_entries WHERE list_id = ?').all(id).map((r) => JSON.parse(r.entry)),
    /** Loads a list whole, replacing the one with the same source (or, for uploads, the same name). */
    replaceWatchlist({ name, kind, source, entries }) {
      return transaction(() => {
        const old = source === 'upload' ? db.prepare("SELECT id FROM watchlists WHERE source = 'upload' AND lower(name) = lower(?)").get(name) : db.prepare('SELECT id FROM watchlists WHERE source = ?').get(source);
        if (old) {
          db.prepare('DELETE FROM watchlist_entries WHERE list_id = ?').run(old.id);
          db.prepare('DELETE FROM watchlists WHERE id = ?').run(old.id);
        }
        const id = Number(db.prepare('INSERT INTO watchlists (name, kind, source, entries, loaded_at) VALUES (?, ?, ?, ?, ?)').run(name, kind, source, entries.length, now()).lastInsertRowid);
        const add = db.prepare('INSERT INTO watchlist_entries (list_id, entry) VALUES (?, ?)');
        for (const e of entries) add.run(id, JSON.stringify(e));
        return id;
      });
    },
    removeWatchlist(id) {
      return transaction(() => {
        const old = db.prepare('SELECT * FROM watchlists WHERE id = ?').get(id);
        if (!old) return null;
        db.prepare('DELETE FROM watchlist_entries WHERE list_id = ?').run(id);
        db.prepare('DELETE FROM watchlists WHERE id = ?').run(id);
        return old;
      });
    },
    /** Marks every customer due for screening (a list changed). */
    screenEveryoneAgain() {
      for (const row of db.prepare('SELECT client_id, state FROM customers').all()) {
        const state = unseal(row.state);
        if (!state.closed) q.putCustomer.run(row.client_id, seal({ ...state, screenedAt: 0, retryAt: null, nextDueAt: 0 }), 0, now());
      }
    },
    customers: () => db.prepare('SELECT client_id, state, updated_at FROM customers').all().map((r) => ({ clientId: r.client_id, updatedAt: r.updated_at, ...unseal(r.state) })),

    // -------- face liveness checks (the outcome only; pictures are never stored)

    addLiveness({ id, clientId, purpose, amountKobo, status, provider, ttlMs }) {
      db.prepare('INSERT INTO liveness (id, client_id, purpose, amount_kobo, status, provider, created_at, expires_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?)').run(id, clientId ?? null, purpose, amountKobo, status, provider ?? null, now(), now() + ttlMs);
    },
    livenessTries: (clientId, since) => Number(db.prepare("SELECT COUNT(*) AS n FROM liveness WHERE client_id = ? AND created_at >= ? AND status = 'failed'").get(clientId, since).n),
    /** Whether this check covers a payment: passed, this customer's, not used, not expired, for at least this amount. */
    livenessCovers: (id, clientId, amountKobo) =>
      !!db.prepare("SELECT 1 AS ok FROM liveness WHERE id = ? AND client_id = ? AND status = 'passed' AND expires_at > ? AND amount_kobo >= ?").get(String(id ?? ''), clientId, now(), amountKobo),
    useLiveness: (id) => Number(db.prepare("UPDATE liveness SET status = 'used' WHERE id = ? AND status = 'passed'").run(id).changes) === 1,

    // -------- limits and instant payment opt-out the customer chose

    controls(clientId) {
      const row = db.prepare('SELECT settings FROM controls WHERE client_id = ?').get(clientId);
      return row ? JSON.parse(row.settings) : {};
    },
    saveControls(clientId, settings) {
      db.prepare('INSERT INTO controls (client_id, settings, updated_at) VALUES (?, ?, ?) ON CONFLICT (client_id) DO UPDATE SET settings = excluded.settings, updated_at = excluded.updated_at').run(clientId, JSON.stringify(settings), now());
    },

    // -------- cases and regulatory reports

    /** Opens a case, or returns the open one with the same key so one problem is one case. */
    openCase({ kind, openKey = null, clientId = null, title, detail = {}, dueAt = null, actor = null }) {
      const open = openKey ? db.prepare('SELECT id FROM cases WHERE open_key = ?').get(openKey) : null;
      if (open) return { id: open.id, created: false };
      const r = db.prepare("INSERT INTO cases (kind, open_key, client_id, status, title, detail, due_at, created_at, updated_at) VALUES (?, ?, ?, 'open', ?, ?, ?, ?, ?)").run(kind, openKey, clientId, title, seal(detail), dueAt, now(), now());
      const id = Number(r.lastInsertRowid);
      this.audit('case_opened', { actor, clientId, detail: { case: id, kind, title } });
      return { id, created: true };
    },
    cases({ status = null, clientId = null, limit = 200 } = {}) {
      return db.prepare(`SELECT * FROM cases WHERE (? IS NULL OR status = ? OR (? = 'active' AND status != 'closed')) AND (? IS NULL OR client_id = ?) ORDER BY status = 'closed', COALESCE(due_at, created_at + 999999999999), id DESC LIMIT ?`)
        .all(status, status, status, clientId, clientId, limit).map(caseView);
    },
    case(id) {
      const row = db.prepare('SELECT * FROM cases WHERE id = ?').get(id);
      if (!row) return null;
      const notes = db.prepare('SELECT at, actor, note FROM case_notes WHERE case_id = ? ORDER BY at').all(id).map((n) => ({ ...n, note: unseal(n.note), at: new Date(n.at).toISOString() }));
      return { ...caseView(row), notes };
    },
    updateCase(id, { status, assignee, note, actor }) {
      const cur = db.prepare('SELECT * FROM cases WHERE id = ?').get(id);
      if (!cur) return null;
      const next = status ?? cur.status;
      db.prepare('UPDATE cases SET status = ?, assignee = ?, open_key = CASE WHEN ? = \'closed\' THEN NULL ELSE open_key END, updated_at = ? WHERE id = ?').run(next, assignee === undefined ? cur.assignee : assignee, next, now(), id);
      if (note) db.prepare('INSERT INTO case_notes (case_id, at, actor, note) VALUES (?, ?, ?, ?)').run(id, now(), actor ?? null, seal(note));
      this.audit('case_updated', { actor, clientId: cur.client_id, detail: { case: id, from: cur.status, to: next, ...(assignee !== undefined ? { assignee } : {}), noted: !!note } });
      return this.case(id);
    },
    caseCounts: () => Object.fromEntries(db.prepare('SELECT status, COUNT(*) AS n FROM cases GROUP BY status').all().map((r) => [r.status, Number(r.n)])),

    createReport({ kind, caseId = null, clientId, content, actor, dueAt }) {
      const id = Number(db.prepare("INSERT INTO reports (kind, case_id, client_id, status, content, prepared_by, due_at, created_at, updated_at) VALUES (?, ?, ?, 'draft', ?, ?, ?, ?, ?)").run(kind, caseId, clientId, seal(content), actor, dueAt, now(), now()).lastInsertRowid);
      this.audit('report_drafted', { actor, clientId, detail: { report: id, kind, case: caseId } });
      return this.report(id);
    },
    report: (id) => reportView(db.prepare('SELECT * FROM reports WHERE id = ?').get(id)),
    reports: (limit = 200) => db.prepare('SELECT * FROM reports ORDER BY id DESC LIMIT ?').all(limit).map(reportView),
    moveReport(id, { status, approvedBy = null, filedRef = null, actor }) {
      const cur = this.report(id);
      db.prepare('UPDATE reports SET status = ?, approved_by = COALESCE(?, approved_by), filed_ref = COALESCE(?, filed_ref), updated_at = ? WHERE id = ?').run(status, approvedBy, filedRef, now(), id);
      this.audit(`report_${status}`, { actor, clientId: cur.clientId, detail: { report: id, kind: cur.kind, filedRef } });
      return this.report(id);
    },
    /** Approved transfers of one customer in a period, for reports. */
    transfersOf: (clientId, since) => db.prepare("SELECT id, amount_kobo, reference, flags, created_at FROM transfers WHERE client_id = ? AND created_at >= ? AND status = 'confirmed' ORDER BY created_at DESC LIMIT 500").all(clientId, since)
      .map((t) => ({ reference: t.reference, amount: t.amount_kobo / 100, flags: JSON.parse(t.flags), at: new Date(t.created_at).toISOString() })),

    // -------- audit log

    /** Audit entries for staff, newest first, before a sequence number. */
    auditPage({ type = null, clientId = null, before = null, limit = 100 } = {}) {
      return db.prepare('SELECT seq, at, type, actor, client_id, detail, hash FROM events WHERE (? IS NULL OR type = ?) AND (? IS NULL OR client_id = ?) AND (? IS NULL OR seq < ?) ORDER BY seq DESC LIMIT ?')
        .all(type, type, clientId, clientId, before, before, limit)
        .map((e) => ({ seq: e.seq, at: new Date(e.at).toISOString(), type: e.type, actor: e.actor, clientId: e.client_id, detail: JSON.parse(e.detail), hash: e.hash.slice(0, 12) }));
    },
    auditTypes: () => db.prepare('SELECT DISTINCT type FROM events ORDER BY type').all().map((r) => r.type),

    /** Appends an audit event. detail is any JSON-able value. */
    audit(type, { actor = null, clientId = null, detail = {} } = {}) {
      return transaction(() => {
        const last = q.last.get();
        const entry = { seq: (last?.seq ?? 0) + 1, at: now(), type, actor, client_id: clientId, detail: JSON.stringify(detail) };
        const prev = last?.hash ?? GENESIS;
        q.append.run(entry.seq, entry.at, type, actor, clientId, entry.detail, prev, entryHash(prev, entry));
        return entry.seq;
      });
    },
    /** Walks the whole log. { ok, entries } or { ok: false, entries, brokenAt } at the first entry that doesn't check out. */
    verifyAudit() {
      let prev = GENESIS;
      let expected = 1;
      let entries = 0;
      for (const e of q.all.iterate()) {
        entries++;
        if (e.seq !== expected || e.prev_hash !== prev || e.hash !== entryHash(prev, e)) return { ok: false, entries, brokenAt: e.seq };
        prev = e.hash;
        expected++;
      }
      return { ok: true, entries };
    },
    recentEvents(clientId = null, limit = 50) {
      return q.recent.all(clientId, clientId, limit).map((e) => ({ ...e, at: new Date(e.at).toISOString(), detail: JSON.parse(e.detail) }));
    },

    close: () => db.close()
  };
}
