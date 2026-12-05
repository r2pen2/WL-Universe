const { test } = require("node:test");
const assert = require("node:assert/strict");
const express = require("express");
const { createWhoamiRouter } = require("./whoami");

const users = {
  events: { permissions: { events: true, siteText: false } },
  visitor: { permissions: { events: false } },
};
const verifyIdToken = async (slug, token) => {
  assert.equal(slug, "room01890");
  if (!(token in users) && token !== "sso") throw new Error("bad token");
  return { uid: token, email: `${token}@example.com` };
};
const deps = { verifyIdToken, verifiedEmail: async () => "" };

async function withServer(fn, extra = {}) {
  const app = express();
  app.use((req, _res, next) => {
    req.wlSite = { slug: "room01890", usersCollection: "users-R01" };
    req.wlCtx = {
      db: { collection: () => ({ doc: (uid) => ({ get: async () => ({ exists: uid in users, data: () => users[uid] }) }) }) },
    };
    next();
  });
  app.use("/whoami", createWhoamiRouter({ ...deps, ...extra }));
  const server = app.listen(0);
  try {
    await fn(async (token) => {
      const res = await fetch(`http://127.0.0.1:${server.address().port}/whoami`, {
        headers: token ? { "X-Firebase-Auth": `Bearer ${token}` } : {},
      });
      return { status: res.status, body: await res.json().catch(() => null) };
    });
  } finally {
    server.close();
  }
}

test("a verified token gets the user's permissions on the site", async () => {
  await withServer(async (get) => {
    const res = await get("events");
    assert.equal(res.status, 200);
    assert.deepEqual(res.body, { ok: true, uid: "events", email: "events@example.com", permissions: { events: true, siteText: false } });
    assert.deepEqual((await get("visitor")).body.permissions, { events: false });
  });
});

test("no token or a bad one is 401", async () => {
  await withServer(async (get) => {
    assert.equal((await get("")).status, 401);
    assert.equal((await get("forged")).status, 401);
  });
});

test("joed.dev SSO admins of the site are operators even without a users doc", async () => {
  await withServer(
    async (get) => {
      const res = await get("sso");
      assert.equal(res.status, 200);
      assert.equal(res.body.permissions.op, true);
    },
    { verifiedEmail: async () => "joe@example.com", lumosGrants: async () => true },
  );
});
