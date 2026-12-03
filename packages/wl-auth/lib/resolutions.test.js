const { test } = require("node:test");
const assert = require("node:assert/strict");
const { createResolutionWatcher, latestNote, GRACE_MS } = require("./resolutions");

const NOW = Date.parse("2026-12-02T12:00:00Z");
const ago = (ms) => new Date(NOW - ms).toISOString();

/** Firestore stand-in for one site: docs by path, with runTransaction over get/update. */
function fakeDb(threads) {
  const docs = new Map(Object.entries(threads).map(([id, d]) => [`changeRequests/${id}`, { ...d }]));
  const ref = (path) => ({
    path,
    get: async () => ({ exists: docs.has(path), data: () => ({ ...docs.get(path) }) }),
    update: async (patch) => { docs.set(path, { ...docs.get(path), ...patch }); },
  });
  return {
    docs,
    collection: (name) => ({ doc: (id) => ref(`${name}/${id}`) }),
    runTransaction: async (fn) => fn({ get: (r) => r.get(), update: (r, patch) => r.update(patch) }),
  };
}

function fakePlane({ items, comments = {} }) {
  const added = [];
  return {
    added,
    listStates: async () => [{ id: "s-done", group: "completed" }, { id: "s-todo", group: "unstarted" }, { id: "s-x", group: "cancelled" }],
    listLabels: async () => [{ id: "l-garden", name: "you-can-do-it-gardening" }, { id: "l-cat", name: "component-catalog" }],
    listWorkItems: async () => items,
    listComments: async (id) => comments[id] || [],
    addComment: async (id, html) => { added.push({ id, html }); },
    getProjectIdentifier: async () => "WL",
  };
}

const thread = {
  email: "jess@example.com",
  name: "Jessica Zander",
  subject: "[Change request] WL-24 · youcandoitgardening.com",
  label: "youcandoitgardening.com",
  description: "Make the clip heading bigger",
};

const item = (seq, extra = {}) => ({
  id: `i${seq}`, sequence_id: seq, state: "s-done", labels: ["l-garden"], completed_at: ago(GRACE_MS + 60000), ...extra,
});

function setup({ items, threads = { "WL-24": thread }, comments, send }) {
  const db = fakeDb(threads);
  const plane = fakePlane({ items, comments });
  const sent = [];
  const watcher = createResolutionWatcher({
    plane,
    dbForSite: (slug) => (slug === "you-can-do-it-gardening" ? db : null),
    send: send || (async (mail) => { sent.push(mail); }),
    now: () => NOW,
  });
  return { db, plane, sent, watcher };
}

test("a finished request gets one 'done' email in its thread, with Joe's note, and Plane is told", async () => {
  const { db, plane, sent, watcher } = setup({
    items: [item(24)],
    comments: {
      i24: [
        { comment_html: "<p>Heading is now an h2.</p>", comment_stripped: "Heading is now an h2.", created_at: ago(9e5) },
        { comment_html: "<p>Done: merged <a>#120</a></p>", comment_stripped: "Done: merged #120", created_at: ago(8e5) },
      ],
    },
  });
  assert.deepEqual(await watcher.tick(), ["WL-24"]);
  assert.equal(sent.length, 1);
  assert.equal(sent[0].to, "jess@example.com");
  assert.equal(sent[0].subject, "Re: [Change request] WL-24 · youcandoitgardening.com");
  assert.equal(sent[0].inReplyTo, "<change-request-wl-24@joed.dev>");
  assert.match(sent[0].text, /Hi Jessica,/);
  assert.match(sent[0].text, /Heading is now an h2\./);
  assert.doesNotMatch(sent[0].text, /Done: merged/);
  assert.ok(db.docs.get("changeRequests/WL-24").resolvedEmailAt);
  assert.match(plane.added[0].html, /Emailed jess@example.com/);

  await watcher.tick();
  assert.equal(sent.length, 1, "not sent twice");
});

test("a second wl-auth (other host) doesn't send it again", async () => {
  const a = setup({ items: [item(24)] });
  await a.watcher.tick();
  const b = createResolutionWatcher({
    plane: a.plane, dbForSite: () => a.db, send: async (m) => a.sent.push(m), now: () => NOW,
  });
  await b.tick();
  assert.equal(a.sent.length, 1);
});

test("skips: open, cancelled, too recent (grace period), too old, non-site labels, and tickets with no thread", async () => {
  const { sent, watcher } = setup({
    items: [
      item(24, { state: "s-todo" }),
      item(24, { id: "c", state: "s-x" }),
      item(24, { id: "fresh", completed_at: ago(GRACE_MS - 1000) }),
      item(24, { id: "old", completed_at: ago(30 * 24 * 3600 * 1000) }),
      item(30, { labels: ["l-cat"] }),
      item(22),
    ],
  });
  assert.deepEqual(await watcher.tick(), ["WL-22"]);
  assert.equal(sent.length, 0);
});

test("a failed send is retried on the next pass, and gives up after 5 tries", async () => {
  let fail = true;
  const sent = [];
  const { db, watcher } = setup({ items: [item(24)], send: async (m) => { if (fail) throw new Error("smtp"); sent.push(m); } });
  await watcher.tick();
  assert.equal(db.docs.get("changeRequests/WL-24").resolvedEmailAttempts, 1);
  fail = false;
  await watcher.tick();
  assert.equal(sent.length, 1);

  const stuck = setup({ items: [item(24)], send: async () => { throw new Error("smtp"); } });
  for (let i = 0; i < 7; i++) await stuck.watcher.tick();
  assert.equal(stuck.db.docs.get("changeRequests/WL-24").resolvedEmailAttempts, 5);
});

test("latest note: newest human comment; none when only automatic comments", () => {
  assert.equal(latestNote([]), null);
  assert.equal(latestNote([{ comment_html: "<p>Done: merged #1</p>", created_at: "1" }]), null);
  assert.equal(latestNote([{ comment_html: "<p>Emailed a@b that this is done.</p>", created_at: "1" }]), null);
  const note = latestNote([
    { comment_html: "<p>first</p>", created_at: "2026-01-01" },
    { comment_html: "<p>second &amp; <b>last</b></p>", created_at: "2026-01-02" },
  ]);
  assert.equal(note.text, "second & last");
  assert.equal(note.html, "<p>second &amp; <b>last</b></p>");
});
