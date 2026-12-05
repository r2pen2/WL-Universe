// WL-40: wl-events reads the storefront settings that admins save through wl-cms (R6.3), and the
// confirmation email shows the cancellation policy only when it's set (R3.2).
import test, { before, after } from "node:test";
import assert from "node:assert/strict";
import { createRequire } from "node:module";
import { useEnv, world, event } from "./helpers/setup.mjs";
import { listen } from "./helpers/http.mjs";
const require = createRequire(import.meta.url);

useEnv();
const { readSettings, policyText, isWithinOperatingHours } = require("../lib/settings.js");
const { buildConfirmationEmail } = require("../lib/confirm.js");
const { getSite } = require("../lib/sites.js");
const app = require("../server.js");
const { setDbForTests } = require("../lib/firebase.js");

const reg = { name: "Ada", email: "ada@example.com", quantity: 1, amountTotal: 2000, currency: "usd" };

test("readSettings() reads storefrontSettings-<siteKey>/storefront, else the first record, else null [R6.1, R6.3]", async () => {
  const w = world();
  assert.equal(await readSettings(w.db, w.site), null);
  w.db._put("storefrontSettings-R01/other", { cancellationPolicy: "First." });
  assert.equal((await readSettings(w.db, w.site)).cancellationPolicy, "First.");
  w.db._put("storefrontSettings-R01/storefront", { cancellationPolicy: "No refunds.", hoursTue: "10:00-18:00" });
  const s = await readSettings(w.db, w.site);
  assert.equal(s.id, "storefront");
  assert.equal(policyText(s), "No refunds.");
  // The shared hours rule is available to wl-events (WL-39 uses it): Tue Jan 12 2027, New York time.
  assert.equal(isWithinOperatingHours(s, "2027-01-12T10:00", "2027-01-12T11:00"), true);
  assert.equal(isWithinOperatingHours(s, "2027-01-11T10:00", "2027-01-11T11:00"), false);
});

test("readSettings() honours the QA collection prefix [R6.1]", async () => {
  process.env.CMS_COLLECTION_PREFIX = "qa-pr-7-";
  try {
    const w = world();
    w.db._put("qa-pr-7-storefrontSettings-R01/storefront", { cancellationPolicy: "Preview policy." });
    w.db._put("storefrontSettings-R01/storefront", { cancellationPolicy: "Prod policy." });
    assert.equal((await readSettings(w.db, w.site)).cancellationPolicy, "Preview policy.");
  } finally {
    delete process.env.CMS_COLLECTION_PREFIX;
  }
});

test("the confirmation email adds the policy as its own paragraph when it's set [R3.2]", () => {
  const site = getSite("room01890");
  const mail = buildConfirmationEmail(site, event(), reg, { cancellationPolicy: "Full refund up to\n48 hours before. <b>" });
  assert.match(mail.text, /Name: Ada\n\nFull refund up to\n48 hours before\. <b>\n\nRoom 01890/);
  assert.match(mail.html, /<p style="white-space:pre-line">Full refund up to\n48 hours before\. &lt;b&gt;<\/p>/);
});

test("the confirmation email shows nothing for an empty or missing policy [R3.2]", () => {
  const site = getSite("room01890");
  const plain = buildConfirmationEmail(site, event(), reg);
  for (const settings of [null, {}, { cancellationPolicy: "  \n " }]) {
    const mail = buildConfirmationEmail(site, event(), reg, settings);
    assert.equal(mail.text, plain.text);
    assert.equal(mail.html, plain.html);
  }
  assert.doesNotMatch(plain.html, /white-space:pre-line/);
});

let srv;
before(async () => (srv = await listen(app)));
after(() => srv.close());

test("GET /v1/settings/:site returns the policy only, \"\" when there's none, 400 for an unknown site [R6.3]", async () => {
  const w = world();
  setDbForTests("room01890", w.db);
  const get = async (path) => {
    const res = await fetch(`${srv.url}${path}`);
    return { status: res.status, body: await res.json() };
  };
  assert.deepEqual(await get("/v1/settings/room01890"), { status: 200, body: { ok: true, policy: "" } });
  w.db._put("storefrontSettings-R01/storefront", { cancellationPolicy: " No refunds. ", hoursMon: "10:00-18:00", closedDates: "2027-12-25" });
  assert.deepEqual(await get("/v1/settings/room01890"), { status: 200, body: { ok: true, policy: "No refunds." } });
  assert.equal((await get("/v1/settings/no-such-site")).status, 400);
});
