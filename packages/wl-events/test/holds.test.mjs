// Task 4: holds (R3.1-R3.4), against a fake Firestore whose transactions retry on conflicts.
import test from "node:test";
import assert from "node:assert/strict";
import { createRequire } from "node:module";
import { useEnv, world, NOW } from "./helpers/setup.mjs";
const require = createRequire(import.meta.url);

useEnv();
const holds = require("../lib/holds.js");
const { readEvent } = require("../lib/events.js");
const buyer = (n) => ({ quantity: 1, name: `Buyer ${n}`, email: `b${n}@example.com` });

test("a hold counts as taken until it's paid or released [R3.1]", async () => {
  const { db, site, eventId } = world({ capacity: 4 });
  const ev = await readEvent(db, site, eventId);
  const { registrationId } = await holds.holdSpots(db, site, ev, { ...buyer(1), quantity: 3 }, { now: NOW });
  assert.deepEqual(await holds.spotsFor(db, site, ev), { capacity: 4, taken: 3, held: 3, paid: 0, left: 1 });
  const reg = db._get(`registrations-R01/${registrationId}`);
  assert.equal(reg.status, "held");
  assert.equal(reg.quantity, 3);
  assert.equal(reg.checkedIn, false);
  assert.equal(reg.holdExpiresAt, NOW + holds.HOLD_MS);
});

test("racing buyers can't take more than capacity [R3.2]", async () => {
  const { db, site, eventId } = world({ capacity: 3 });
  const ev = await readEvent(db, site, eventId);
  const results = await Promise.allSettled(
    Array.from({ length: 8 }, (_, i) => holds.holdSpots(db, site, ev, buyer(i), { now: NOW })),
  );
  const won = results.filter((r) => r.status === "fulfilled").length;
  const lost = results.filter((r) => r.status === "rejected");
  assert.equal(won, 3);
  assert.equal(lost.length, 5);
  for (const r of lost) assert.equal(r.reason.reason, "sold-out");
  assert.ok(db.stats.retries > 0, "the race really happened (transactions conflicted and retried)");
  assert.deepEqual(db._get(`eventCounters-R01/${eventId}`), { eventId, held: 3, paid: 0 });
  const regs = db._paths().filter((p) => p.startsWith("registrations-R01/"));
  assert.equal(regs.length, 3, "losers leave no registration behind");
});

test("the last two spots can't go to a buyer who wants three [R3.2]", async () => {
  const { db, site, eventId } = world({ capacity: 2 });
  const ev = await readEvent(db, site, eventId);
  await assert.rejects(holds.holdSpots(db, site, ev, { ...buyer(1), quantity: 3 }, { now: NOW }), (e) => {
    assert.equal(e.statusCode, 409);
    assert.equal(e.left, 2);
    assert.match(e.message, /Only 2 spots are left/);
    return true;
  });
});

test("an event with no capacity doesn't limit spots [R3.4]", async () => {
  const { db, site, eventId } = world({ capacity: null });
  const ev = await readEvent(db, site, eventId);
  for (let i = 0; i < 10; i++) await holds.holdSpots(db, site, ev, { ...buyer(i), quantity: 4 }, { now: NOW });
  assert.deepEqual(await holds.spotsFor(db, site, ev), { capacity: null, taken: 40, held: 40, paid: 0, left: null });
});

test("releasing a hold frees its spots, once [R3.3]", async () => {
  const { db, site, eventId } = world({ capacity: 4 });
  const ev = await readEvent(db, site, eventId);
  const { registrationId } = await holds.holdSpots(db, site, ev, { ...buyer(1), quantity: 4 }, { now: NOW });
  assert.equal((await holds.releaseHold(db, site, registrationId, { now: NOW })).changed, true);
  assert.equal((await holds.releaseHold(db, site, registrationId, { now: NOW })).changed, false);
  assert.equal((await holds.spotsFor(db, site, ev)).left, 4);
  assert.equal(db._get(`registrations-R01/${registrationId}`).status, "expired");
});

test("the sweep expires stale holds but leaves live ones and paid ones [R3.3]", async () => {
  const { db, site, eventId } = world({ capacity: 10 });
  const ev = await readEvent(db, site, eventId);
  const stale = await holds.holdSpots(db, site, ev, { ...buyer(1), quantity: 2 }, { now: NOW });
  const live = await holds.holdSpots(db, site, ev, { ...buyer(2), quantity: 1 }, { now: NOW + 20 * 60000 });
  const later = NOW + holds.HOLD_MS + holds.SWEEP_GRACE_MS + 1000;
  assert.equal(await holds.sweepStaleHolds(db, site, { now: NOW + holds.HOLD_MS + 1000 }), 0, "grace period");
  assert.equal(await holds.sweepStaleHolds(db, site, { now: later }), 1);
  assert.equal(db._get(`registrations-R01/${stale.registrationId}`).status, "expired");
  assert.equal(db._get(`registrations-R01/${stale.registrationId}`).releaseReason, "swept");
  assert.equal(db._get(`registrations-R01/${live.registrationId}`).status, "held");
  assert.deepEqual(await holds.spotsFor(db, site, ev), { capacity: 10, taken: 1, held: 1, paid: 0, left: 9 });
});

test("settling: held → paid moves spots to paid; a late payment after expiry still counts [R3.1, R4.1]", async () => {
  const { db, site, eventId } = world({ capacity: 4 });
  const ev = await readEvent(db, site, eventId);
  const a = await holds.holdSpots(db, site, ev, { ...buyer(1), quantity: 2 }, { now: NOW });
  const b = await holds.holdSpots(db, site, ev, { ...buyer(2), quantity: 1 }, { now: NOW });
  await db.runTransaction((tx) => holds.settleInTransaction(tx, db, site, a.registrationId, "paid", {}));
  await holds.releaseHold(db, site, b.registrationId, { now: NOW });
  await db.runTransaction((tx) => holds.settleInTransaction(tx, db, site, b.registrationId, "paid", {}));
  assert.deepEqual(db._get(`eventCounters-R01/${eventId}`), { eventId, held: 0, paid: 3 });
  // Paid stays paid.
  const again = await db.runTransaction((tx) => holds.settleInTransaction(tx, db, site, a.registrationId, "expired", {}));
  assert.equal(again.changed, false);
});

test("openHoldsFor() counts this email's unexpired holds on the event", async () => {
  const { db, site, eventId } = world({ capacity: null });
  const ev = await readEvent(db, site, eventId);
  await holds.holdSpots(db, site, ev, { ...buyer(1), email: "Same@Example.com" }, { now: NOW });
  await holds.holdSpots(db, site, ev, { ...buyer(2), email: "same@example.com" }, { now: NOW });
  assert.equal(await holds.openHoldsFor(db, site, eventId, "same@example.com", { now: NOW }), 2);
  assert.equal(await holds.openHoldsFor(db, site, eventId, "same@example.com", { now: NOW + holds.HOLD_MS + 1 }), 0);
});
