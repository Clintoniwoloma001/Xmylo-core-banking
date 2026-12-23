// Transfer PINs and fingerprint / face sign-off keys, kept by this server in SQLite (node:sqlite).
//
// PINs: scrypt over HMAC-SHA256(pepper, pin) with a salt per customer. The pepper comes from the
// environment (XMYLO_PIN_PEPPER) and is never in the database, so a copied database alone does not
// give PINs away. Three wrong PINs in a row lock the PIN; only a reset after signing in again
// (password and authenticator code) unlocks it.
import { DatabaseSync } from 'node:sqlite';
import { createHmac, randomBytes, scrypt as scryptCb, timingSafeEqual } from 'node:crypto';
import { promisify } from 'node:util';

const scrypt = promisify(scryptCb);
const SCRYPT = { N: 2 ** 15, r: 8, p: 1, maxmem: 64 * 1024 * 1024 };

export const PIN = { length: 4, maxAttempts: 3 };

/** Why a new PIN is not allowed, in words a customer can act on, or null. */
export function pinProblem(pin) {
  if (typeof pin !== 'string' || !new RegExp(`^\\d{${PIN.length}}$`).test(pin)) return `Your PIN must be exactly ${PIN.length} digits.`;
  if (/^(\d)\1+$/.test(pin)) return 'Do not use the same digit for every number.';
  if ('01234567890'.includes(pin) || '09876543210'.includes(pin)) return 'Do not use digits in a row, such as 1234.';
  if (/^(\d\d)\1$/.test(pin)) return 'Do not repeat a pair of digits, such as 1212.';
  return null;
}

/**
 * @param {{ file: string, pepper: string, now?: () => number }} options  file may be ':memory:'
 */
export function openSecurityStore({ file, pepper, now = () => Date.now() }) {
  if (typeof pepper !== 'string' || pepper.length < 32) throw new Error('XMYLO_PIN_PEPPER must be at least 32 characters.');
  const db = new DatabaseSync(file);
  db.exec(`
    PRAGMA journal_mode = WAL;
    PRAGMA busy_timeout = 5000;
    CREATE TABLE IF NOT EXISTS pins (
      username   TEXT PRIMARY KEY,
      hash       BLOB NOT NULL,
      salt       BLOB NOT NULL,
      failed     INTEGER NOT NULL DEFAULT 0,
      locked     INTEGER NOT NULL DEFAULT 0,
      updated_at INTEGER NOT NULL
    ) STRICT;
    CREATE TABLE IF NOT EXISTS passkeys (
      id           TEXT PRIMARY KEY,
      username     TEXT NOT NULL,
      public_key   BLOB NOT NULL,
      alg          INTEGER NOT NULL,
      sign_count   INTEGER NOT NULL,
      label        TEXT NOT NULL,
      created_at   INTEGER NOT NULL,
      last_used_at INTEGER
    ) STRICT;
    CREATE INDEX IF NOT EXISTS passkeys_by_user ON passkeys (username);
    CREATE TABLE IF NOT EXISTS security_events (
      at       INTEGER NOT NULL,
      username TEXT NOT NULL,
      event    TEXT NOT NULL,
      detail   TEXT
    ) STRICT;
  `);

  const q = {
    pin: db.prepare('SELECT hash, salt, failed, locked, updated_at FROM pins WHERE username = ?'),
    setPin: db.prepare(`INSERT INTO pins (username, hash, salt, failed, locked, updated_at) VALUES (?, ?, ?, 0, 0, ?)
      ON CONFLICT (username) DO UPDATE SET hash = excluded.hash, salt = excluded.salt, failed = 0, locked = 0, updated_at = excluded.updated_at`),
    // Takes one try before the PIN is checked, so parallel guesses cannot get past the limit.
    takeTry: db.prepare(`UPDATE pins SET failed = failed + 1 WHERE username = ? AND locked = 0 AND failed < ${PIN.maxAttempts} RETURNING failed`),
    giveBack: db.prepare('UPDATE pins SET failed = 0 WHERE username = ?'),
    lockIfSpent: db.prepare(`UPDATE pins SET locked = 1 WHERE username = ? AND failed >= ${PIN.maxAttempts} RETURNING locked`),
    passkeys: db.prepare('SELECT id, label, created_at, last_used_at FROM passkeys WHERE username = ? ORDER BY created_at'),
    passkey: db.prepare('SELECT id, public_key, alg, sign_count FROM passkeys WHERE username = ? AND id = ?'),
    addPasskey: db.prepare('INSERT INTO passkeys (id, username, public_key, alg, sign_count, label, created_at) VALUES (?, ?, ?, ?, ?, ?, ?)'),
    usedPasskey: db.prepare('UPDATE passkeys SET sign_count = ?, last_used_at = ? WHERE id = ? AND username = ?'),
    removePasskey: db.prepare('DELETE FROM passkeys WHERE username = ? AND id = ? RETURNING label'),
    activated: db.prepare("SELECT at FROM security_events WHERE username = ? AND event IN ('pin_set', 'pin_reset') ORDER BY at DESC LIMIT 1"),
    event: db.prepare('INSERT INTO security_events (at, username, event, detail) VALUES (?, ?, ?, ?)')
  };

  const peppered = (pin) => createHmac('sha256', pepper).update(pin).digest();
  const hashPin = (pin, salt) => scrypt(peppered(pin), salt, 32, SCRYPT);

  return {
    /** { set, locked, triesLeft, updatedAt } for a customer. */
    pinStatus(username) {
      const row = q.pin.get(username);
      if (!row) return { set: false, locked: false, triesLeft: PIN.maxAttempts, updatedAt: null };
      return { set: true, locked: !!row.locked, triesLeft: Math.max(0, PIN.maxAttempts - row.failed), updatedAt: new Date(row.updated_at).toISOString() };
    },

    /** Sets or replaces the PIN and clears any lock. Callers check pinProblem() and who may do this. */
    async setPin(username, pin) {
      const salt = randomBytes(16);
      const hash = await hashPin(pin, salt);
      q.setPin.run(username, hash, salt, now());
    },

    /**
     * Checks a PIN. Returns { ok: true } or { ok: false, reason: 'none' | 'locked' | 'wrong', triesLeft, justLocked }.
     */
    async checkPin(username, pin) {
      const row = q.pin.get(username);
      if (!row) return { ok: false, reason: 'none', triesLeft: 0 };
      const taken = q.takeTry.get(username);
      if (!taken) return { ok: false, reason: 'locked', triesLeft: 0 };
      const given = typeof pin === 'string' && /^\d{1,12}$/.test(pin) ? await hashPin(pin, row.salt) : randomBytes(32);
      if (timingSafeEqual(given, row.hash)) {
        q.giveBack.run(username);
        return { ok: true };
      }
      const justLocked = !!q.lockIfSpent.get(username);
      return { ok: false, reason: justLocked ? 'locked' : 'wrong', justLocked, triesLeft: justLocked ? 0 : PIN.maxAttempts - taken.failed };
    },

    passkeys(username) {
      return q.passkeys.all(username).map((r) => ({
        id: r.id,
        label: r.label,
        createdAt: new Date(r.created_at).toISOString(),
        lastUsedAt: r.last_used_at ? new Date(r.last_used_at).toISOString() : null
      }));
    },

    passkey(username, id) {
      const r = q.passkey.get(username, id);
      return r ? { id: r.id, publicKey: Buffer.from(r.public_key), alg: r.alg, signCount: r.sign_count } : null;
    },

    addPasskey(username, { id, publicKey, alg, signCount, label }) {
      q.addPasskey.run(id, username, publicKey, alg, signCount, label, now());
    },

    passkeyUsed(username, id, signCount) {
      q.usedPasskey.run(signCount, now(), id, username);
    },

    /** Returns the removed key's label, or null when there was no such key. */
    removePasskey(username, id) {
      return q.removePasskey.get(username, id)?.label ?? null;
    },

    /** When the PIN was last set for the first time or reset: the start of CBN's 24-hour activation limit. */
    activatedAt(username) {
      return q.activated.get(username)?.at ?? null;
    },
    record(username, event, detail = null) {
      q.event.run(now(), username, event, detail);
    },

    close: () => db.close()
  };
}
