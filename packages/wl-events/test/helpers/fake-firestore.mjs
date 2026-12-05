// A small in-memory Firestore for wl-events tests: collections, docs, where("field", "==", value),
// and transactions with optimistic concurrency like the real one: a transaction whose reads changed
// before it commits is retried. Reads yield to the event loop, so concurrent transactions interleave.
let autoId = 0;
const tick = () => new Promise((resolve) => setImmediate(resolve));
const clone = (v) => (v === undefined ? undefined : structuredClone(v));

export function createFakeFirestore() {
  const docs = new Map(); // path -> { data, version }
  let version = 0;
  const stats = { commits: 0, retries: 0 };

  const snapshot = (path, entry) => ({
    id: path.split("/").pop(),
    exists: Boolean(entry),
    data: () => clone(entry?.data),
    ref: docRef(path),
  });

  function write(path, data, { merge = false } = {}) {
    const prev = docs.get(path);
    const next = merge && prev ? { ...prev.data, ...clone(data) } : clone(data);
    docs.set(path, { data: next, version: ++version });
  }

  function update(path, data) {
    const prev = docs.get(path);
    if (!prev) throw Object.assign(new Error(`No document to update: ${path}`), { code: 5 });
    write(path, { ...prev.data, ...clone(data) });
  }

  function docRef(path) {
    return {
      id: path.split("/").pop(),
      path,
      async get() {
        await tick();
        return snapshot(path, docs.get(path));
      },
      async set(data, opts) {
        write(path, data, opts);
      },
      async update(data) {
        update(path, data);
      },
    };
  }

  function query(name, filters) {
    return {
      where(field, op, value) {
        if (op !== "==") throw new Error(`fake firestore only supports ==, not ${op}`);
        return query(name, [...filters, [field, value]]);
      },
      async get() {
        await tick();
        const hits = [];
        for (const [path, entry] of docs) {
          const parts = path.split("/");
          if (parts.length !== 2 || parts[0] !== name) continue;
          if (filters.every(([f, v]) => entry.data?.[f] === v)) hits.push(snapshot(path, entry));
        }
        return { docs: hits, size: hits.length, empty: hits.length === 0, forEach: (fn) => hits.forEach(fn) };
      },
    };
  }

  function collection(name) {
    return {
      doc(id) {
        return docRef(`${name}/${id || `auto${++autoId}`}`);
      },
      ...query(name, []),
    };
  }

  async function runTransaction(fn, { maxAttempts = 10 } = {}) {
    for (let attempt = 1; attempt <= maxAttempts; attempt++) {
      const reads = new Map();
      const writes = [];
      const tx = {
        async get(ref) {
          if (writes.length) throw new Error("Firestore transactions require all reads before writes");
          // A query (e.g. a whole collection): read as of now; only document reads are conflict-checked.
          if (!ref.path) return ref.get();
          await tick();
          const entry = docs.get(ref.path);
          reads.set(ref.path, entry ? entry.version : 0);
          return snapshot(ref.path, entry);
        },
        set(ref, data, opts) {
          writes.push(() => write(ref.path, data, opts));
          return tx;
        },
        update(ref, data) {
          writes.push(() => update(ref.path, data));
          return tx;
        },
      };
      const result = await fn(tx);
      await tick(); // the commit's round trip: other transactions run meanwhile
      // Commit: synchronous, so atomic in this single-threaded fake.
      const stale = [...reads].some(([path, v]) => (docs.get(path)?.version ?? 0) !== v);
      if (stale) {
        stats.retries += 1;
        continue;
      }
      writes.forEach((w) => w());
      stats.commits += 1;
      return result;
    }
    throw new Error("transaction: too much contention");
  }

  return {
    collection,
    doc: (path) => docRef(path),
    runTransaction,
    stats,
    /** Test helpers. */
    _put: (path, data) => write(path, data),
    _get: (path) => clone(docs.get(path)?.data),
    _paths: () => [...docs.keys()],
  };
}

/** A fake Stripe: records checkout sessions created; set `state.fail` to make creation throw. */
export function createFakeStripe({ fail = false } = {}) {
  const created = [];
  const state = { fail };
  let n = 0;
  return {
    created,
    state,
    checkout: {
      sessions: {
        async create(params, options) {
          if (state.fail) throw new Error("Stripe is down");
          created.push({ params, options });
          n += 1;
          return { id: `cs_test_${n}`, url: `https://checkout.stripe.com/c/pay/cs_test_${n}`, expires_at: params.expires_at };
        },
      },
    },
  };
}
