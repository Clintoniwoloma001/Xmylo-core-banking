// In-memory sessions. A restart signs everyone out, which is acceptable here: they sign in again with Keycloak.
import { randomBytes } from 'node:crypto';

export function createSessionStore({ idleMs, absoluteMs, now = () => Date.now() }) {
  /** @type {Map<string, any>} */
  const sessions = new Map();

  const sweeper = setInterval(() => {
    for (const [id, session] of sessions) if (expired(session)) sessions.delete(id);
  }, 60_000);
  sweeper.unref();

  function expired(session) {
    const t = now();
    return t - session.lastSeen > idleMs || t - session.createdAt > absoluteMs;
  }

  return {
    create(data) {
      const id = randomBytes(32).toString('base64url');
      const t = now();
      const session = { ...data, id, createdAt: t, lastSeen: t };
      sessions.set(id, session);
      return session;
    },
    /** Returns the live session and refreshes its idle timer, or null. */
    touch(id) {
      if (typeof id !== 'string' || id.length > 64) return null;
      const session = sessions.get(id);
      if (!session) return null;
      if (expired(session)) {
        sessions.delete(id);
        return null;
      }
      session.lastSeen = now();
      return session;
    },
    destroy(id) {
      sessions.delete(id);
    },
    expiresAt(session) {
      return Math.min(session.lastSeen + idleMs, session.createdAt + absoluteMs);
    },
    size: () => sessions.size,
    close: () => clearInterval(sweeper)
  };
}
