/**
 * A short-lived cache for Firestore reads.
 *
 * wl-cms used to serve reads from caches kept up to date by `onSnapshot` listeners. Those streams
 * stall on the stack hosts (see the wl-auth routes/auth.js note): the cache then never changes again,
 * so saves land in Firestore but every page keeps showing the old content until wl-cms restarts.
 * Reads now go to Firestore, and this cache only absorbs the bursts of identical requests a page
 * load makes. Saves made through wl-cms clear their entry right away; anything written elsewhere
 * shows up within `ttlMs`.
 */
const DEFAULT_TTL_MS = 30 * 1000;

function createReadCache({ ttlMs = DEFAULT_TTL_MS, now = Date.now } = {}) {
  const entries = new Map();

  return {
    /** The cached value for `key`, or undefined when there is none or it has expired. */
    get(key) {
      const entry = entries.get(key);
      if (!entry) return undefined;
      if (now() - entry.at >= ttlMs) {
        entries.delete(key);
        return undefined;
      }
      return entry.value;
    },
    set(key, value) {
      entries.set(key, { value, at: now() });
    },
    delete(key) {
      entries.delete(key);
    },
  };
}

module.exports = { createReadCache, DEFAULT_TTL_MS };
