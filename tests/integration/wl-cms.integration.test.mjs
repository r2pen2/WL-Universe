/**
 * wl-cms integration tests (WL-40): storefront offerings are ordinary site models, stored per site
 * through wl-cms /site-models and listed back to anyone with the site's public CMS key. Over HTTP
 * only: no browser, no host files or secrets.
 *
 *   room01890  /wl-config.js gives the public CMS key, as the site's own pages use it
 *   wl-cms     /site-models saves an offering (into qa-pr-<n>-offerings-R01 on a preview), lists it
 *              back with every field the settings page shows, and deletes it
 *
 * The test offering carries the run id and is deleted in after(), pass or fail.
 */
import { describe, test, before, after } from "node:test";
import assert from "node:assert/strict";
import { target, appUrl, defer, runDeferred } from "./lib/target.mjs";
import { http, fetchWlConfig } from "./lib/services.mjs";

const SITE = "room01890";
const SITE_KEY = "R01";

const t = target();
const skip = !t.configured ? "SDET_TARGET is not set (run through r2pen2/sdet, or set SDET_TARGET=pr SDET_PR=<n>)" : false;
const writes = t.kind === "prod" ? "prod run: steps that write data run on PR previews only" : false;

const ctx = {
  siteUrl: appUrl(t, SITE),
  cms: null, // { url, apiKey, site } from the site's /wl-config.js
  offeringId: `int-${t.runId}`.replace(/[^A-Za-z0-9_-]/g, "-"),
};

const cmsRequest = (method, path, body) =>
  http(method, `${ctx.cms.url}${path}`, { body, headers: { Authorization: `Bearer ${ctx.cms.apiKey}`, "X-WL-Site": ctx.cms.site } });

/**
 * The offerings list, retried for a few seconds until `ready(list)`: wl-cms answers repeat reads of a
 * collection from a Firestore listener, which catches up with a write a moment later.
 */
async function offeringsUntil(ready) {
  let res;
  for (let i = 0; i < 10; i++) {
    res = await cmsRequest("GET", "/site-models?collection=offerings");
    if (res.status === 200 && Array.isArray(res.body) && ready(res.body)) return res;
    await new Promise((r) => setTimeout(r, 1000));
  }
  return res;
}

describe("wl-cms storefront offerings (room01890) on the deployed services", { skip, timeout: 2 * 60 * 1000 }, () => {
  before(async () => {
    ctx.cms = await fetchWlConfig(ctx.siteUrl, "WL_CMS");
  });

  after(async () => {
    const failures = await runDeferred();
    if (failures.length) console.error(`::warning::${failures.length} cleanup step(s) failed; see above`);
  });

  test("1. the offerings collection is readable with the site's public key (WL-40 R6.2)", async () => {
    const res = await cmsRequest("GET", "/site-models?collection=offerings");
    assert.equal(res.status, 200, res.text);
    assert.ok(Array.isArray(res.body), "a list");
  });

  test("2. an offering saved through wl-cms is listed back with its fields, then deleted (WL-40 R4.1, R4.2, R6.1)", { skip: writes }, async (tt) => {
    const offering = {
      name: `Integration test ${t.runId}`,
      priceUnit: "per hour",
      description: `Created by the WL-40 integration tests, run ${t.runId}. Deleted when the run ends.`,
      price: 42.5,
      defaultMinutes: 90,
      order: 999,
      usesRoom: true,
      active: false,
    };
    defer("delete the test offering", async () => {
      const res = await cmsRequest("POST", "/site-models", { collection: "offerings", action: "delete", documentId: ctx.offeringId });
      if (res.status !== 200) throw new Error(`wl-cms delete answered ${res.status}`);
    });
    const saved = await cmsRequest("POST", "/site-models", { collection: "offerings", documentId: ctx.offeringId, documentData: offering });
    assert.equal(saved.status, 200, `wl-cms save answered ${saved.status}: ${saved.text}`);

    const listed = await offeringsUntil((list) => list.some((o) => o.id === ctx.offeringId));
    assert.equal(listed.status, 200, listed.text);
    const found = listed.body.find((o) => o.id === ctx.offeringId);
    assert.ok(found, `offering ${ctx.offeringId} isn't listed`);
    assert.deepEqual({ ...found, id: undefined }, { ...offering, id: undefined });

    const deleted = await cmsRequest("POST", "/site-models", { collection: "offerings", action: "delete", documentId: ctx.offeringId });
    assert.equal(deleted.status, 200, deleted.text);
    const gone = await offeringsUntil((list) => !list.some((o) => o.id === ctx.offeringId));
    assert.ok(!gone.body.some((o) => o.id === ctx.offeringId), "the deleted offering is still listed");
    tt.diagnostic(`offering ${ctx.offeringId} in ${t.prefix}offerings-${SITE_KEY} via ${ctx.cms.url}: saved, listed, deleted`);
  });
});
