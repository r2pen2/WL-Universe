import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { createRequire } from "node:module";

// Manual takedown deadline (catalog takedownAt, lib/entitlement.js computeEntitlement).

const require = createRequire(import.meta.url);
const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "site-billing-takedown-"));
fs.writeFileSync(
  path.join(tmp, "sites.json"),
  JSON.stringify({
    sites: [
      { id: "due", hosts: ["due.example"], billingRequired: true, exempt: false, takedownAt: "2026-12-14T19:00:00-05:00" },
      { id: "rider", hosts: ["rider.example"], billedWith: "due" },
      { id: "free", hosts: ["free.example"], billingRequired: false, exempt: true, takedownAt: "2026-12-14T19:00:00-05:00" },
    ],
  }),
);
process.env.SITE_BILLING_CATALOG_PATH = path.join(tmp, "sites.json");
process.env.SITE_BILLING_STATE_DIR = path.join(tmp, "state");
process.env.SITE_BILLING_TRAEFIK_DYNAMIC_PATH = path.join(tmp, "traefik", "billing-blocks.yml");
delete process.env.SITE_BILLING_READ_ONLY;

const { readState, computeEntitlement, ENTITLEMENTS } = require("../lib/entitlement.js");
const { enforceAll } = require("../lib/enforcer.js");

const before = new Date("2026-12-14T23:59:00Z"); // 6:59pm ET
const after = new Date("2026-12-15T00:00:00Z"); // 7:00pm ET

test("an unsubscribed site stays up until its deadline, then is paused and stopped", () => {
  const site = readState().sites.due;
  assert.equal(site.takedownAt, "2026-12-14T19:00:00-05:00");
  assert.equal(computeEntitlement(site, null, before).entitlement, ENTITLEMENTS.ACTIVE);
  const down = computeEntitlement(site, null, after);
  assert.equal(down.entitlement, ENTITLEMENTS.SUSPENDED);
  assert.equal(down.softBlocked, true);
  assert.equal(down.composeDesired, "stopped");
  assert.equal(down.pastDueSince, null, "no incident, so no late-payment emails are queued");
});

test("paying lifts the deadline", () => {
  const site = readState().sites.due;
  for (const status of ["active", "trialing"]) {
    assert.equal(computeEntitlement(site, status, after).entitlement, ENTITLEMENTS.ACTIVE);
  }
  assert.equal(computeEntitlement(site, "past_due", after).entitlement, ENTITLEMENTS.SUSPENDED);
});

test("a site billed with it goes down with it; an exempt site never does", () => {
  const { sites } = readState();
  assert.equal(computeEntitlement(sites.rider, null, after).entitlement, ENTITLEMENTS.SUSPENDED);
  assert.equal(computeEntitlement(sites.free, null, after).entitlement, ENTITLEMENTS.ACTIVE);
});

test("the enforcer writes the takedown and its Traefik block", () => {
  const result = enforceAll(after);
  const due = result.sites.find((s) => s.id === "due");
  assert.equal(due.composeDesired, "stopped");
  assert.ok(result.softBlocked.includes("due") || fs.readFileSync(process.env.SITE_BILLING_TRAEFIK_DYNAMIC_PATH, "utf8").includes("due.example"));
});

test("removing takedownAt from the catalog lifts it", () => {
  const file = process.env.SITE_BILLING_CATALOG_PATH;
  const cat = JSON.parse(fs.readFileSync(file, "utf8"));
  delete cat.sites[0].takedownAt;
  fs.writeFileSync(file, JSON.stringify(cat));
  const site = readState().sites.due;
  assert.equal(site.takedownAt, null);
  assert.equal(computeEntitlement(site, null, after).entitlement, ENTITLEMENTS.ACTIVE);
});
