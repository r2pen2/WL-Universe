// Task 1 / R6.1: every Firestore collection wl-events uses goes through server-legos cmsCollection(),
// so a QA preview (CMS_COLLECTION_PREFIX) never touches prod data.
import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { createRequire } from "node:module";
const require = createRequire(import.meta.url);

const libDir = path.join(path.dirname(fileURLToPath(import.meta.url)), "../lib");
const site = { slug: "room01890", siteKey: "R01" };

test("collection names follow wl-cms v2 naming: <name>-<siteKey> [R6.1]", () => {
  delete process.env.CMS_COLLECTION_PREFIX;
  const c = require("../lib/collections.js");
  assert.equal(c.eventsCollection(site), "events-R01");
  assert.equal(c.settingsCollection(site), "storefrontSettings-R01");
  assert.equal(c.registrationsCollection(site), "registrations-R01");
  assert.equal(c.countersCollection(site), "eventCounters-R01");
  assert.equal(c.stripeEventsCollection(site), "stripeEvents-R01");
  assert.equal(c.offeringsCollection(site), "offerings-R01");
  assert.equal(c.contactsCollection(site), "siteContacts-R01");
  assert.equal(c.bookingsCollection(site), "bookings-R01");
  assert.equal(c.roomDaysCollection(site), "roomDays-R01");
});

test("a QA prefix is applied to every collection [R6.1]", () => {
  process.env.CMS_COLLECTION_PREFIX = "qa-pr-140-";
  try {
    const c = require("../lib/collections.js");
    for (const fn of Object.values(c)) assert.match(fn(site), /^qa-pr-140-/);
  } finally {
    delete process.env.CMS_COLLECTION_PREFIX;
  }
});

test("no lib file names a Firestore collection except through lib/collections.js [R6.1]", () => {
  const helpers = /\.collection\((eventsCollection|settingsCollection|registrationsCollection|countersCollection|stripeEventsCollection|offeringsCollection|contactsCollection|bookingsCollection|roomDaysCollection)\(site\)\)/;
  for (const file of fs.readdirSync(libDir)) {
    const src = fs.readFileSync(path.join(libDir, file), "utf8");
    for (const line of src.split("\n").filter((l) => l.includes(".collection("))) {
      assert.match(line, helpers, `${file}: ${line.trim()}`);
    }
  }
});

test("wl-cms /site-models refuses wl-events' private collections, so the public CMS key can't read buyers [R5.3, R4.1]", () => {
  const { isPrivateCollection } = require("../../wl-cms/routes/models.js");
  const c = require("../lib/collections.js");
  for (const fn of [c.registrationsCollection, c.countersCollection, c.stripeEventsCollection, c.bookingsCollection, c.roomDaysCollection]) {
    const full = fn(site);
    const logical = full.replace(/-R01$/, "");
    assert.equal(isPrivateCollection(full), true, full);
    assert.equal(isPrivateCollection(logical), true, logical);
    assert.equal(isPrivateCollection(`qa-pr-140-${full}`), true);
  }
  assert.equal(isPrivateCollection("events"), false, "events stay editable in the CMS");
  assert.equal(isPrivateCollection("storefrontSettings"), false, "storefront settings stay editable in the CMS (WL-40)");
  assert.equal(isPrivateCollection("offerings"), false, "offerings stay editable in the CMS (WL-40)");
});
