// The hub's own records, one SQLite file per bank. Personal details (names, phone numbers, ID numbers) are
// encrypted with the bank's data key (AES-256-GCM); one-time codes are kept only as keyed hashes.
import { DatabaseSync } from 'node:sqlite';
import { createCipheriv, createDecipheriv, createHmac, randomBytes, randomUUID, timingSafeEqual } from 'node:crypto';

export function openStore({ file, dataKey, now = () => Date.now() }) {
  if (typeof dataKey !== 'string' || dataKey.length < 32) throw new Error('XMYLO_HUB_DATA_KEY must be at least 32 characters.');
  const key = createHmac('sha256', dataKey).update('xmylo-hub:encryption').digest();
  const mac = (...parts) => createHmac('sha256', dataKey).update(parts.join('\u001f')).digest('hex');
  const seal = (value) => {
    const iv = randomBytes(12);
    const c = createCipheriv('aes-256-gcm', key, iv);
    const body = Buffer.concat([c.update(JSON.stringify(value), 'utf8'), c.final()]);
    return Buffer.concat([iv, c.getAuthTag(), body]).toString('base64');
  };
  const open = (text) => {
    if (!text) return null;
    const raw = Buffer.from(text, 'base64');
    const d = createDecipheriv('aes-256-gcm', key, raw.subarray(0, 12));
    d.setAuthTag(raw.subarray(12, 28));
    return JSON.parse(Buffer.concat([d.update(raw.subarray(28)), d.final()]).toString('utf8'));
  };

  const db = new DatabaseSync(file);
  db.exec(`
    PRAGMA journal_mode = WAL;
    PRAGMA busy_timeout = 5000;
    CREATE TABLE IF NOT EXISTS applications (
      id          TEXT PRIMARY KEY,
      kind        TEXT NOT NULL,
      status      TEXT NOT NULL,
      data        TEXT NOT NULL,
      id_key      TEXT,
      code_hash   TEXT,
      code_tries  INTEGER NOT NULL DEFAULT 0,
      code_sends  INTEGER NOT NULL DEFAULT 0,
      code_until  INTEGER NOT NULL DEFAULT 0,
      client_id   INTEGER,
      created_at  INTEGER NOT NULL,
      updated_at  INTEGER NOT NULL
    ) STRICT;
    CREATE INDEX IF NOT EXISTS applications_open ON applications (status, updated_at);
    CREATE TABLE IF NOT EXISTS payments (
      id            TEXT PRIMARY KEY,
      kind          TEXT NOT NULL,
      client_id     INTEGER NOT NULL,
      account_id    INTEGER NOT NULL,
      request_key   TEXT NOT NULL UNIQUE,
      amount_kobo   INTEGER NOT NULL,
      fee_kobo      INTEGER NOT NULL,
      status        TEXT NOT NULL,
      provider      TEXT,
      provider_ref  TEXT,
      detail        TEXT NOT NULL,
      created_at    INTEGER NOT NULL,
      updated_at    INTEGER NOT NULL,
      next_check_at INTEGER
    ) STRICT;
    CREATE INDEX IF NOT EXISTS payments_by_client ON payments (client_id, created_at);
    CREATE INDEX IF NOT EXISTS payments_pending ON payments (status, next_check_at);
    CREATE INDEX IF NOT EXISTS payments_by_provider_ref ON payments (provider, provider_ref);
    CREATE TABLE IF NOT EXISTS mandates (
      account_id  INTEGER PRIMARY KEY,
      kind        TEXT NOT NULL,
      owner_id    INTEGER NOT NULL,
      data        TEXT NOT NULL,
      created_at  INTEGER NOT NULL,
      updated_at  INTEGER NOT NULL
    ) STRICT;
    CREATE TABLE IF NOT EXISTS signatories (
      account_id INTEGER NOT NULL,
      client_id  INTEGER NOT NULL,
      role       TEXT NOT NULL,
      PRIMARY KEY (account_id, client_id)
    ) STRICT;
    CREATE INDEX IF NOT EXISTS signatories_by_client ON signatories (client_id);
    CREATE TABLE IF NOT EXISTS instructions (
      id          TEXT PRIMARY KEY,
      account_id  INTEGER NOT NULL,
      created_by  INTEGER NOT NULL,
      request_key TEXT NOT NULL UNIQUE,
      status      TEXT NOT NULL,
      data        TEXT NOT NULL,
      created_at  INTEGER NOT NULL,
      expires_at  INTEGER NOT NULL,
      updated_at  INTEGER NOT NULL
    ) STRICT;
    CREATE INDEX IF NOT EXISTS instructions_by_account ON instructions (account_id, status);
    CREATE TABLE IF NOT EXISTS invitations (
      id         TEXT PRIMARY KEY,
      kind       TEXT NOT NULL,
      from_id    INTEGER NOT NULL,
      to_id      INTEGER NOT NULL,
      status     TEXT NOT NULL,
      data       TEXT NOT NULL,
      created_at INTEGER NOT NULL,
      expires_at INTEGER NOT NULL
    ) STRICT;
    CREATE INDEX IF NOT EXISTS invitations_to ON invitations (to_id, status);
    CREATE TABLE IF NOT EXISTS credit_reports (
      client_id INTEGER PRIMARY KEY,
      report    TEXT NOT NULL,
      at        INTEGER NOT NULL
    ) STRICT;
    CREATE TABLE IF NOT EXISTS credit_decisions (
      id         TEXT PRIMARY KEY,
      client_id  INTEGER NOT NULL,
      loan_id    INTEGER UNIQUE,
      status     TEXT NOT NULL,
      data       TEXT NOT NULL,
      created_at INTEGER NOT NULL,
      updated_at INTEGER NOT NULL
    ) STRICT;
    CREATE INDEX IF NOT EXISTS credit_decisions_by_client ON credit_decisions (client_id, created_at);
    CREATE TABLE IF NOT EXISTS report_schedules (
      id          TEXT PRIMARY KEY,
      data        TEXT NOT NULL,
      active      INTEGER NOT NULL,
      next_run_at INTEGER NOT NULL,
      created_at  INTEGER NOT NULL
    ) STRICT;
    CREATE TABLE IF NOT EXISTS report_runs (
      id          TEXT PRIMARY KEY,
      schedule_id TEXT NOT NULL,
      status      TEXT NOT NULL,
      data        TEXT NOT NULL,
      next_try_at INTEGER,
      has_files   INTEGER NOT NULL DEFAULT 0,
      created_at  INTEGER NOT NULL
    ) STRICT;
    CREATE INDEX IF NOT EXISTS report_runs_by_date ON report_runs (created_at);
    CREATE TABLE IF NOT EXISTS alerts_sent (
      key TEXT PRIMARY KEY,
      at  INTEGER NOT NULL
    ) STRICT;
    CREATE TABLE IF NOT EXISTS counters (
      name  TEXT PRIMARY KEY,
      value INTEGER NOT NULL
    ) STRICT;
    CREATE TABLE IF NOT EXISTS events (
      seq       INTEGER PRIMARY KEY,
      at        INTEGER NOT NULL,
      type      TEXT NOT NULL,
      actor     TEXT,
      client_id INTEGER,
      detail    TEXT NOT NULL
    ) STRICT;
  `);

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

  const app = (row) =>
    row && {
      id: row.id,
      kind: row.kind,
      status: row.status,
      data: open(row.data),
      clientId: row.client_id,
      codeTries: row.code_tries,
      codeSends: row.code_sends,
      codeUntil: row.code_until,
      createdAt: row.created_at,
      updatedAt: row.updated_at
    };
  const payment = (row) =>
    row && {
      id: row.id,
      kind: row.kind,
      clientId: row.client_id,
      accountId: row.account_id,
      amount: row.amount_kobo / 100,
      fee: row.fee_kobo / 100,
      status: row.status,
      provider: row.provider,
      providerRef: row.provider_ref,
      detail: open(row.detail),
      createdAt: row.created_at,
      updatedAt: row.updated_at,
      nextCheckAt: row.next_check_at
    };
  const creditDecision = (row) => row && { ...open(row.data), id: row.id, clientId: row.client_id, loanId: row.loan_id, status: row.status, createdAt: new Date(row.created_at).toISOString() };
  const mandate = (row) => row && { accountId: row.account_id, kind: row.kind, ownerId: row.owner_id, ...open(row.data), createdAt: row.created_at };
  const instruction = (row) =>
    row && { id: row.id, accountId: row.account_id, createdBy: row.created_by, status: row.status, ...open(row.data), createdAt: row.created_at, expiresAt: row.expires_at, updatedAt: row.updated_at };
  const schedule = (row) => row && { ...open(row.data), id: row.id, active: !!row.active, nextRunAt: row.next_run_at };
  const reportRun = (row) => row && { ...open(row.data), id: row.id, scheduleId: row.schedule_id, status: row.status, nextTryAt: row.next_try_at, createdAt: row.created_at };
  const invitation = (row) =>
    row && { id: row.id, kind: row.kind, fromId: row.from_id, toId: row.to_id, status: row.status, ...open(row.data), createdAt: row.created_at, expiresAt: row.expires_at };

  return {
    mac,
    /** A keyed fingerprint of an ID number or other secret: lets the hub notice repeats without storing it. */
    fingerprint: (...parts) => mac('fp', ...parts),

    // -------- one-time codes
    codeHash: (applicationId, code) => mac('code', applicationId, code),
    codeMatches(applicationId, code, hash) {
      if (!hash) return false;
      const a = Buffer.from(mac('code', applicationId, code), 'hex');
      const b = Buffer.from(hash, 'hex');
      return a.length === b.length && timingSafeEqual(a, b);
    },

    // -------- applications (account opening, minors, joint and corporate accounts)
    createApplication({ kind, status, data, idKey = null }) {
      const id = randomUUID();
      const t = now();
      db.prepare('INSERT INTO applications (id, kind, status, data, id_key, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?, ?)').run(id, kind, status, seal(data), idKey, t, t);
      return id;
    },
    application: (id) => app(db.prepare('SELECT * FROM applications WHERE id = ?').get(id)),
    updateApplication(id, { status, data, clientId } = {}) {
      const cur = db.prepare('SELECT * FROM applications WHERE id = ?').get(id);
      if (!cur) return null;
      db.prepare('UPDATE applications SET status = ?, data = ?, client_id = ?, updated_at = ? WHERE id = ?').run(
        status ?? cur.status,
        data ? seal(data) : cur.data,
        clientId ?? cur.client_id,
        now(),
        id
      );
      return app(db.prepare('SELECT * FROM applications WHERE id = ?').get(id));
    },
    setCode(id, hash, ttlMs) {
      db.prepare('UPDATE applications SET code_hash = ?, code_tries = 0, code_sends = code_sends + 1, code_until = ?, updated_at = ? WHERE id = ?').run(hash, now() + ttlMs, now(), id);
    },
    codeOf: (id) => db.prepare('SELECT code_hash, code_tries, code_until FROM applications WHERE id = ?').get(id),
    codeTried: (id) => db.prepare('UPDATE applications SET code_tries = code_tries + 1 WHERE id = ?').run(id),
    clearCode: (id) => db.prepare("UPDATE applications SET code_hash = NULL, code_until = 0 WHERE id = ?").run(id),
    /** Applications for the same ID number started since a time (abuse limits). */
    applicationsFor: (idKey, since) => db.prepare('SELECT COUNT(*) AS n FROM applications WHERE id_key = ? AND created_at >= ?').get(idKey, since).n,
    applicationsWaiting: (statuses) =>
      db.prepare(`SELECT * FROM applications WHERE status IN (${statuses.map(() => '?').join(',')}) ORDER BY updated_at LIMIT 50`).all(...statuses).map(app),
    expireApplications(before) {
      return db.prepare("UPDATE applications SET status = 'expired', data = ?, updated_at = ? WHERE status IN ('code_sent', 'verified') AND updated_at < ?").run(seal({ expired: true }), now(), before).changes;
    },

    // -------- payments (interbank transfers and bills)
    /** Creates a payment, or returns the one already made with this request key (idempotency). */
    createPayment({ id, kind, clientId, accountId, requestKey, amount, fee, status, detail }) {
      return transaction(() => {
        const existing = db.prepare('SELECT * FROM payments WHERE request_key = ?').get(requestKey);
        if (existing) return { payment: payment(existing), created: false };
        const t = now();
        db.prepare(
          'INSERT INTO payments (id, kind, client_id, account_id, request_key, amount_kobo, fee_kobo, status, detail, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)'
        ).run(id, kind, clientId, accountId, requestKey, Math.round(amount * 100), Math.round(fee * 100), status, seal(detail), t, t);
        return { payment: payment(db.prepare('SELECT * FROM payments WHERE id = ?').get(id)), created: true };
      });
    },
    payment: (id) => payment(db.prepare('SELECT * FROM payments WHERE id = ?').get(id)),
    paymentByRequestKey: (key) => payment(db.prepare('SELECT * FROM payments WHERE request_key = ?').get(key)),
    paymentByProviderRef: (provider, ref) => payment(db.prepare('SELECT * FROM payments WHERE provider = ? AND provider_ref = ?').get(provider, ref)),
    updatePayment(id, { status, provider, providerRef, detail, nextCheckAt } = {}) {
      const cur = db.prepare('SELECT * FROM payments WHERE id = ?').get(id);
      if (!cur) return null;
      db.prepare('UPDATE payments SET status = ?, provider = ?, provider_ref = ?, detail = ?, next_check_at = ?, updated_at = ? WHERE id = ?').run(
        status ?? cur.status,
        provider === undefined ? cur.provider : provider,
        providerRef === undefined ? cur.provider_ref : providerRef,
        detail ? seal(detail) : cur.detail,
        nextCheckAt === undefined ? cur.next_check_at : nextCheckAt,
        now(),
        id
      );
      return payment(db.prepare('SELECT * FROM payments WHERE id = ?').get(id));
    },
    paymentsDue: (t, limit = 20) =>
      db.prepare("SELECT * FROM payments WHERE status IN ('created', 'pending', 'debited', 'sending', 'reversing') AND next_check_at IS NOT NULL AND next_check_at <= ? ORDER BY next_check_at LIMIT ?").all(t, limit).map(payment),
    // -------- credit bureau reports and loan decisions
    creditReport(clientId) {
      const row = db.prepare('SELECT report, at FROM credit_reports WHERE client_id = ?').get(clientId);
      return row ? { report: open(row.report), at: row.at } : null;
    },
    saveCreditReport(clientId, report) {
      db.prepare('INSERT INTO credit_reports (client_id, report, at) VALUES (?, ?, ?) ON CONFLICT (client_id) DO UPDATE SET report = excluded.report, at = excluded.at').run(clientId, seal(report), now());
    },
    createCreditDecision({ clientId, status, data }) {
      const id = randomUUID();
      db.prepare('INSERT INTO credit_decisions (id, client_id, status, data, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?)').run(id, clientId, status, seal(data), now(), now());
      return id;
    },
    creditDecision: (id) => creditDecision(db.prepare('SELECT * FROM credit_decisions WHERE id = ?').get(String(id ?? ''))),
    creditDecisions: ({ clientId = null, loanId = null, status = null, limit = 200 } = {}) =>
      db.prepare('SELECT * FROM credit_decisions WHERE (? IS NULL OR client_id = ?) AND (? IS NULL OR loan_id = ?) AND (? IS NULL OR status = ?) ORDER BY created_at DESC LIMIT ?').all(clientId, clientId, loanId, loanId, status, status, limit).map(creditDecision),
    creditDecisionOfLoan: (loanId) => creditDecision(db.prepare('SELECT * FROM credit_decisions WHERE loan_id = ?').get(loanId)),
    detachCreditDecision: (id) => db.prepare('UPDATE credit_decisions SET loan_id = NULL, updated_at = ? WHERE id = ?').run(now(), id),
    updateCreditDecision(id, { status, loanId, data }) {
      const cur = this.creditDecision(id);
      const { id: _i, clientId: _c, loanId: _l, status: _s, createdAt: _t, ...kept } = cur;
      db.prepare('UPDATE credit_decisions SET status = ?, loan_id = ?, data = ?, updated_at = ? WHERE id = ?').run(status ?? cur.status, loanId ?? cur.loanId, seal({ ...kept, ...(data ?? {}) }), now(), id);
      return this.creditDecision(id);
    },

    // -------- scheduled reports and customer alerts
    transaction,
    /** True the first time only. */
    once(name) {
      return Number(db.prepare('INSERT INTO counters (name, value) VALUES (?, 1) ON CONFLICT(name) DO NOTHING').run(name).changes) === 1;
    },
    schedules: () => db.prepare('SELECT * FROM report_schedules ORDER BY created_at, id').all().map(schedule),
    schedule: (id) => schedule(db.prepare('SELECT * FROM report_schedules WHERE id = ?').get(id)),
    schedulesDue: (t) => db.prepare('SELECT * FROM report_schedules WHERE active = 1 AND next_run_at <= ?').all(t).map(schedule),
    saveSchedule({ id = null, data, active, nextRunAt }) {
      const cur = id ? db.prepare('SELECT * FROM report_schedules WHERE id = ?').get(id) : null;
      const key = id ?? randomUUID();
      if (cur) db.prepare('UPDATE report_schedules SET data = ?, active = ?, next_run_at = ? WHERE id = ?').run(data ? seal(data) : cur.data, active === undefined ? cur.active : active ? 1 : 0, nextRunAt, key);
      else db.prepare('INSERT INTO report_schedules (id, data, active, next_run_at, created_at) VALUES (?, ?, ?, ?, ?)').run(key, seal(data), active ? 1 : 0, nextRunAt, now());
      return this.schedule(key);
    },
    deleteSchedule: (id) => db.prepare('DELETE FROM report_schedules WHERE id = ?').run(id),
    createReportRun({ scheduleId, data, nextTryAt }) {
      const id = randomUUID();
      db.prepare("INSERT INTO report_runs (id, schedule_id, status, data, next_try_at, created_at) VALUES (?, ?, 'waiting', ?, ?, ?)").run(id, scheduleId, seal(data), nextTryAt, now());
      return this.reportRun(id);
    },
    reportRun: (id) => reportRun(db.prepare('SELECT * FROM report_runs WHERE id = ?').get(id)),
    reportRuns: (limit) => db.prepare('SELECT * FROM report_runs ORDER BY created_at DESC, rowid DESC LIMIT ?').all(limit).map(reportRun),
    reportRunsDue: (t) => db.prepare("SELECT id FROM report_runs WHERE status = 'waiting' AND next_try_at <= ? ORDER BY next_try_at LIMIT 10").all(t).map((r) => r.id),
    updateReportRun(id, { status, nextTryAt, data }) {
      const cur = db.prepare('SELECT * FROM report_runs WHERE id = ?').get(id);
      const next = { ...open(cur.data), ...(data ?? {}) };
      db.prepare('UPDATE report_runs SET status = ?, next_try_at = ?, data = ?, has_files = ? WHERE id = ?').run(status ?? cur.status, nextTryAt === undefined ? cur.next_try_at : nextTryAt, seal(next), next.files?.length ? 1 : 0, id);
      return this.reportRun(id);
    },
    /** Old files hold customer data, so they are dropped; the record of the run stays. */
    forgetReportFiles(before) {
      for (const { id } of db.prepare("SELECT id FROM report_runs WHERE has_files = 1 AND status != 'waiting' AND created_at < ? LIMIT 20").all(before)) this.updateReportRun(id, { data: { files: [] } });
    },
    alerted: (key) => !!db.prepare('SELECT 1 AS yes FROM alerts_sent WHERE key = ?').get(key),
    markAlerted: (key) => db.prepare('INSERT INTO alerts_sent (key, at) VALUES (?, ?) ON CONFLICT(key) DO NOTHING').run(key, now()),
    forgetAlerts: (before) => db.prepare('DELETE FROM alerts_sent WHERE at < ?').run(before),

    /** Everything in a period, for reconciliation, reports and dashboards. */
    paymentsBetween: (from, to, limit = 20_000) => db.prepare('SELECT * FROM payments WHERE created_at >= ? AND created_at < ? ORDER BY created_at LIMIT ?').all(from, to, limit).map(payment),
    applicationCounts: (since) => db.prepare("SELECT kind, status, COUNT(*) AS n FROM applications WHERE created_at >= ? GROUP BY kind, status").all(since).map((r) => ({ kind: r.kind, status: r.status, n: Number(r.n) })),
    paymentsNeedingReview: () => db.prepare("SELECT * FROM payments WHERE status = 'needs_review' ORDER BY created_at LIMIT 200").all().map(payment),
    paymentsOf: (clientId, limit = 30) => db.prepare('SELECT * FROM payments WHERE client_id = ? ORDER BY created_at DESC LIMIT ?').all(clientId, limit).map(payment),
    /** The next number in a named sequence (payment references). */
    next(name) {
      return transaction(() => {
        db.prepare('INSERT INTO counters (name, value) VALUES (?, 1) ON CONFLICT(name) DO UPDATE SET value = value + 1').run(name);
        return db.prepare('SELECT value FROM counters WHERE name = ?').get(name).value;
      });
    },

    // -------- mandates: who may operate an account, and how many must approve
    saveMandate({ accountId, kind, ownerId, data, signatories }) {
      transaction(() => {
        const t = now();
        db.prepare(
          'INSERT INTO mandates (account_id, kind, owner_id, data, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?) ON CONFLICT(account_id) DO UPDATE SET kind = excluded.kind, owner_id = excluded.owner_id, data = excluded.data, updated_at = excluded.updated_at'
        ).run(accountId, kind, ownerId, seal(data), t, t);
        db.prepare('DELETE FROM signatories WHERE account_id = ?').run(accountId);
        for (const s of signatories) db.prepare('INSERT INTO signatories (account_id, client_id, role) VALUES (?, ?, ?)').run(accountId, s.clientId, s.role);
      });
    },
    mandate: (accountId) => mandate(db.prepare('SELECT * FROM mandates WHERE account_id = ?').get(accountId)),
    mandatesFor: (clientId) =>
      db
        .prepare('SELECT m.*, s.role AS my_role FROM signatories s JOIN mandates m ON m.account_id = s.account_id WHERE s.client_id = ? ORDER BY m.created_at')
        .all(clientId)
        .map((row) => ({ ...mandate(row), myRole: row.my_role })),
    mandatesOwnedBy: (clientId) => db.prepare('SELECT * FROM mandates WHERE owner_id = ?').all(clientId).map(mandate),
    signatoriesOf: (accountId) => db.prepare('SELECT client_id AS clientId, role FROM signatories WHERE account_id = ?').all(accountId),

    // -------- instructions waiting for signatories
    createInstruction({ id, accountId, createdBy, requestKey, status, data, ttlMs }) {
      return transaction(() => {
        const existing = db.prepare('SELECT * FROM instructions WHERE request_key = ?').get(requestKey);
        if (existing) return { instruction: instruction(existing), created: false };
        const t = now();
        db.prepare('INSERT INTO instructions (id, account_id, created_by, request_key, status, data, created_at, expires_at, updated_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)').run(
          id, accountId, createdBy, requestKey, status, seal(data), t, t + ttlMs, t
        );
        return { instruction: instruction(db.prepare('SELECT * FROM instructions WHERE id = ?').get(id)), created: true };
      });
    },
    instruction: (id) => instruction(db.prepare('SELECT * FROM instructions WHERE id = ?').get(id)),
    /** Changes an instruction only if it is still in the status the caller read (no double execution). */
    updateInstruction(id, fromStatus, { status, data }) {
      const cur = db.prepare('SELECT * FROM instructions WHERE id = ?').get(id);
      if (!cur || cur.status !== fromStatus) return null;
      const changed = db.prepare('UPDATE instructions SET status = ?, data = ?, updated_at = ? WHERE id = ? AND status = ?').run(status, data ? seal(data) : cur.data, now(), id, fromStatus).changes;
      return changed ? instruction(db.prepare('SELECT * FROM instructions WHERE id = ?').get(id)) : null;
    },
    instructionsFor: (accountIds, limit = 50) =>
      accountIds.length
        ? db.prepare(`SELECT * FROM instructions WHERE account_id IN (${accountIds.map(() => '?').join(',')}) ORDER BY created_at DESC LIMIT ?`).all(...accountIds, limit).map(instruction)
        : [],
    expireInstructions() {
      return db.prepare("UPDATE instructions SET status = 'expired', updated_at = ? WHERE status = 'pending' AND expires_at < ?").run(now(), now()).changes;
    },

    // -------- invitations (a co-holder must accept a joint account)
    createInvitation({ kind, fromId, toId, data, ttlMs }) {
      const id = randomUUID();
      const t = now();
      db.prepare('INSERT INTO invitations (id, kind, from_id, to_id, status, data, created_at, expires_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?)').run(id, kind, fromId, toId, 'pending', seal(data), t, t + ttlMs);
      return id;
    },
    invitation: (id) => invitation(db.prepare('SELECT * FROM invitations WHERE id = ?').get(id)),
    invitationsFor: (clientId) =>
      db.prepare("SELECT * FROM invitations WHERE (to_id = ? OR from_id = ?) AND created_at > ? ORDER BY created_at DESC LIMIT 20").all(clientId, clientId, now() - 30 * 86_400_000).map(invitation),
    setInvitation(id, fromStatus, status, data) {
      const cur = db.prepare('SELECT * FROM invitations WHERE id = ?').get(id);
      if (!cur || cur.status !== fromStatus) return null;
      db.prepare('UPDATE invitations SET status = ?, data = ? WHERE id = ? AND status = ?').run(status, data ? seal(data) : cur.data, id, fromStatus);
      return invitation(db.prepare('SELECT * FROM invitations WHERE id = ?').get(id));
    },

    // -------- audit log
    audit(type, { actor = null, clientId = null, detail = {} } = {}) {
      return Number(db.prepare('INSERT INTO events (at, type, actor, client_id, detail) VALUES (?, ?, ?, ?, ?)').run(now(), type, actor, clientId, JSON.stringify(detail)).lastInsertRowid);
    },
    events: (clientId, limit = 50) =>
      db.prepare('SELECT seq, at, type, actor, client_id AS clientId, detail FROM events WHERE (? IS NULL OR client_id = ?) ORDER BY seq DESC LIMIT ?').all(clientId, clientId, limit).map((e) => ({ ...e, detail: JSON.parse(e.detail) })),

    close: () => db.close()
  };
}
