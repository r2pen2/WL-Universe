// node --test packages/wl-cms
const test = require("node:test");
const assert = require("node:assert/strict");
const express = require("express");
const { createTextRouter } = require("./text");
const { createModelsRouter } = require("./models");
const { createReadCache } = require("../lib/readCache");

/** A Firestore stand-in that counts reads and never fires listeners (like a stalled stream). */
function fakeDb(initial = {}) {
  const docs = new Map(Object.entries(initial));
  const db = {
    reads: 0,
    doc(path) {
      return {
        get: async () => {
          db.reads += 1;
          return { exists: docs.has(path), data: () => docs.get(path) };
        },
        set: async (data) => { docs.set(path, data); },
        delete: async () => { docs.delete(path); },
      };
    },
    collection(name) {
      return {
        get: async () => {
          db.reads += 1;
          const list = [...docs].filter(([p]) => p.startsWith(`${name}/`));
          return { forEach: (fn) => list.forEach(([p, d]) => fn({ id: p.split("/")[1], data: () => ({ ...d }) })) };
        },
        add: async (data) => { docs.set(`${name}/new${docs.size}`, data); },
        onSnapshot: () => { throw new Error("routes must not rely on onSnapshot"); },
      };
    },
  };
  return db;
}

async function startApp(db, cache = createReadCache()) {
  const app = express();
  app.use(express.json());
  app.use((req, _res, next) => {
    req.wlSite = { slug: "test", stack: "v1", modelsStack: "v1" };
    req.wlCtx = { db, cache };
    next();
  });
  app.use("/site-text", createTextRouter());
  app.use("/site-models", createModelsRouter());
  const server = await new Promise((resolve) => { const s = app.listen(0, () => resolve(s)); });
  const base = `http://127.0.0.1:${server.address().port}`;
  return { base, close: () => server.close() };
}

test("a text save is served right away", async (t) => {
  const db = fakeDb({ "siteText/footer": { text: "old" } });
  const { base, close } = await startApp(db);
  t.after(close);

  assert.equal(await (await fetch(`${base}/site-text?id=footer`)).text(), "old");
  const save = await fetch(`${base}/site-text`, {
    method: "POST", headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ id: "footer", newText: "new" }),
  });
  assert.equal(save.status, 200);
  assert.equal(await (await fetch(`${base}/site-text?id=footer`)).text(), "new");
});

test("repeat text reads within the TTL hit the cache, including misses", async (t) => {
  const db = fakeDb({ "siteText/a": { text: "A" } });
  const { base, close } = await startApp(db);
  t.after(close);

  for (let i = 0; i < 5; i++) await fetch(`${base}/site-text?id=a`);
  assert.equal(db.reads, 1);
  assert.equal((await fetch(`${base}/site-text?id=missing`)).status, 404);
  assert.equal((await fetch(`${base}/site-text?id=missing`)).status, 404);
  assert.equal(db.reads, 2);
});

test("text written elsewhere shows up once the cache entry expires", async (t) => {
  let clock = 0;
  const db = fakeDb({ "siteText/a": { text: "A" } });
  const { base, close } = await startApp(db, createReadCache({ ttlMs: 1000, now: () => clock }));
  t.after(close);

  assert.equal(await (await fetch(`${base}/site-text?id=a`)).text(), "A");
  await db.doc("siteText/a").set({ text: "B" });
  assert.equal(await (await fetch(`${base}/site-text?id=a`)).text(), "A");
  clock = 1000;
  assert.equal(await (await fetch(`${base}/site-text?id=a`)).text(), "B");
});

test("a model save is served right away", async (t) => {
  const db = fakeDb({ "external-resources/r1": { title: "Old" } });
  const { base, close } = await startApp(db);
  t.after(close);

  const first = await (await fetch(`${base}/site-models?collection=external-resources`)).json();
  assert.deepEqual(first, [{ title: "Old", id: "r1" }]);
  const save = await fetch(`${base}/site-models`, {
    method: "POST", headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ collection: "external-resources", documentId: "r1", documentData: { title: "New" } }),
  });
  assert.equal(save.status, 200);
  const after = await (await fetch(`${base}/site-models?collection=external-resources`)).json();
  assert.deepEqual(after, [{ title: "New", id: "r1" }]);
});
