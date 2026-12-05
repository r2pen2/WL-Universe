// WL-39 tasks 3–6: bookings against a fake Firestore (transactions retry on conflicts), a fake
// Stripe and a fake site-mail. Wall-clock times are America/New_York.
import test, { before, after } from "node:test";
import assert from "node:assert/strict";
import { createRequire } from "node:module";
import { useEnv, NOW, ACCOUNT } from "./helpers/setup.mjs";
import { createFakeFirestore, createFakeStripe } from "./helpers/fake-firestore.mjs";
import { fakeSiteMail } from "./helpers/http.mjs";
const require = createRequire(import.meta.url);

useEnv({ SITE_MAIL_API_KEY: "mail-test-key" });
const bookings = require("../lib/bookings.js");
const { handleConnectEvent } = require("../lib/webhooks.js");
const { bookingIcs, fold } = require("../lib/ics.js");
const { getSite } = require("../lib/sites.js");

// NOW is Sunday 2027-01-10, 7:00 New York. Tuesday 2027-01-12 is open 10:00-14:00.
const DAY = "2027-01-12";
const SETTINGS = { hoursTue: "10:00-14:00", hoursWed: "10:00-14:00", cancellationPolicy: "Free to cancel up to 24 hours before." };
const OFFERINGS = {
  consult: { name: "Consultation", price: null, priceUnit: "per booking", defaultMinutes: 60, usesRoom: false, active: true },
  rental: { name: "Space rental", price: 40, priceUnit: "per hour", defaultMinutes: 120, usesRoom: true, active: true },
  paidConsult: { name: "Paid consultation", price: 75, priceUnit: "per booking", defaultMinutes: 60, usesRoom: true, active: true },
  old: { name: "Retired", price: null, priceUnit: "per booking", defaultMinutes: 60, active: false },
};

function world({ events = {} } = {}) {
  const db = createFakeFirestore();
  db._put("storefrontSettings-R01/storefront", SETTINGS);
  for (const [id, o] of Object.entries(OFFERINGS)) db._put(`offerings-R01/${id}`, o);
  for (const [id, e] of Object.entries(events)) db._put(`events-R01/${id}`, e);
  db._put("siteContacts-R01/a", { type: "address", value: "38 Church St, 2nd Floor\nWinchester, MA 01890" });
  db._put("siteContacts-R01/b", { type: "formRecipient", value: "heidi@example.com" });
  return { db, site: getSite("room01890") };
}
const visitor = (n, extra = {}) => ({ offeringId: "consult", start: `${DAY}T10:00`, name: `Visitor ${n}`, email: `v${n}@example.com`, message: "Planning a party", ...extra });

let mail;
before(async () => {
  mail = await fakeSiteMail();
  process.env.SITE_MAIL_URL = mail.url;
});
after(() => mail.close());

test("open times leave out events and bookings, and use the stored length [R1.1, R1.2, R2.3]", async () => {
  const { db, site } = world({ events: { e1: { title: "Lesson", startsAt: `${DAY}T12:00`, endsAt: `${DAY}T13:00` } } });
  const consult = await bookings.readOffering(db, site, "consult");
  let r = await bookings.openSlots(db, site, consult, DAY, { now: NOW, minutes: 240 });
  assert.equal(r.minutes, 60, "a fixed-length offering ignores the visitor's length");
  assert.deepEqual(r.slots, ["10:00", "10:30", "11:00", "13:00"].map((t) => `${DAY}T${t}`));
  await bookings.createBooking({ site, db, body: visitor(1), now: NOW });
  r = await bookings.openSlots(db, site, consult, DAY, { now: NOW });
  assert.deepEqual(r.slots, ["11:00", "13:00"].map((t) => `${DAY}T${t}`), "a booking blocks Heidi's time (A4)");
  const rental = await bookings.readOffering(db, site, "rental");
  r = await bookings.openSlots(db, site, rental, DAY, { now: NOW, minutes: 30 });
  assert.deepEqual(r.slots, ["11:00", "11:30", "13:00", "13:30"].map((t) => `${DAY}T${t}`));
  assert.throws(() => bookings.lengthFor(rental, 45), /half-hour/);
});

test("a free booking is confirmed at once and emails the visitor and Heidi with the invite [R2.2, R3.1, R3.2]", async () => {
  const { db, site } = world();
  mail.sent.length = 0;
  const result = await bookings.createBooking({ site, db, body: visitor(1), now: NOW });
  assert.equal(result.confirmed, true);
  const b = db._get(`bookings-R01/${result.bookingId}`);
  assert.equal(b.status, "confirmed");
  assert.equal(b.end, `${DAY}T11:00`);
  assert.ok(b.confirmationSentAt && b.ownerNotifiedAt);
  assert.deepEqual(db._get(`roomDays-R01/${DAY}`).intervals, [{ start: `${DAY}T10:00`, end: `${DAY}T11:00`, bookingId: result.bookingId, usesRoom: false, holdExpiresAt: null }]);
  assert.deepEqual(mail.sent.map((m) => m.body.to), ["v1@example.com", "heidi@example.com"]);
  const [toVisitor, toHeidi] = mail.sent.map((m) => m.body);
  assert.match(toVisitor.text, /Free to cancel/, "the policy is in the visitor's email when set");
  assert.doesNotMatch(toHeidi.text, /Free to cancel/);
  assert.equal(toHeidi.replyTo, "v1@example.com");
  const ics = Buffer.from(toVisitor.attachments[0].content, "base64").toString();
  assert.match(ics, /DTSTART;TZID=America\/New_York:20270112T100000/);
  assert.match(ics, /LOCATION:38 Church St\\, 2nd Floor\\, Winchester\\, MA 01890/);
  // Sent once: a second call sends nothing.
  const again = await require("../lib/confirm.js").sendBookingConfirmationOnce(db, site, result.bookingId, { now: NOW });
  assert.equal(again.skipped, "already-sent");
  assert.equal(mail.sent.length, 2);
});

test("without a policy, the visitor's email has none [R3.2]", async () => {
  const { db, site } = world();
  db._put("storefrontSettings-R01/storefront", { ...SETTINGS, cancellationPolicy: "" });
  mail.sent.length = 0;
  await bookings.createBooking({ site, db, body: visitor(1), now: NOW });
  assert.doesNotMatch(mail.sent[0].body.text, /cancel/i);
});

test("the same time again is refused with 409, and so is an overlap [R2.4]", async () => {
  const { db, site } = world();
  await bookings.createBooking({ site, db, body: visitor(1), now: NOW });
  await assert.rejects(bookings.createBooking({ site, db, body: visitor(2), now: NOW }), (e) => e.statusCode === 409 && e.reason === "taken");
  await assert.rejects(bookings.createBooking({ site, db, body: visitor(3, { start: `${DAY}T10:30` }), now: NOW }), (e) => e.statusCode === 409);
  await assert.rejects(bookings.createBooking({ site, db, body: visitor(4, { start: `${DAY}T09:00` }), now: NOW }), (e) => e.reason === "hours");
  await assert.rejects(bookings.createBooking({ site, db, body: visitor(5, { start: `${DAY}T10:15` }), now: NOW }), (e) => e.statusCode === 400);
});

test("racing visitors for one slot (and overlapping slots): exactly one wins [R2.1]", async () => {
  const { db, site } = world();
  const starts = ["10:00", "10:00", "10:30", "10:00", "10:30", "10:00"];
  const results = await Promise.allSettled(starts.map((t, i) => bookings.createBooking({ site, db, body: visitor(i, { start: `${DAY}T${t}` }), now: NOW })));
  const won = results.filter((r) => r.status === "fulfilled");
  assert.equal(won.length, 1);
  for (const r of results.filter((x) => x.status === "rejected")) assert.equal(r.reason.statusCode, 409);
  assert.ok(db.stats.retries > 0, "the race really happened");
  assert.equal(db._get(`roomDays-R01/${DAY}`).intervals.length, 1);
  assert.equal(db._paths().filter((p) => p.startsWith("bookings-R01/")).length, 1, "losers leave no booking behind");
});

test("only active offerings can be booked; a visitor has at most 2 open bookings [R1.3, Risks]", async () => {
  const { db, site } = world();
  await assert.rejects(bookings.createBooking({ site, db, body: visitor(1, { offeringId: "old" }), now: NOW }), (e) => e.statusCode === 409 && e.reason === "inactive");
  await assert.rejects(bookings.createBooking({ site, db, body: visitor(1, { offeringId: "nope" }), now: NOW }), (e) => e.statusCode === 404);
  await bookings.createBooking({ site, db, body: visitor(1), now: NOW });
  await bookings.createBooking({ site, db, body: visitor(1, { start: `${DAY}T11:00` }), now: NOW });
  await assert.rejects(bookings.createBooking({ site, db, body: visitor(1, { start: `${DAY}T13:00` }), now: NOW }), (e) => e.statusCode === 429);
});

test("a paid booking holds the time and starts Checkout on the connected account, priced from the offering [R2.2, R2.3]", async () => {
  const { db, site } = world();
  const stripe = createFakeStripe();
  const result = await bookings.createBooking({ site, db, stripe, body: visitor(1, { offeringId: "rental", minutes: 90, price: 1 }), now: NOW });
  assert.match(result.url, /^https:\/\/checkout\.stripe\.com/);
  const { params, options } = stripe.created[0];
  assert.equal(options.stripeAccount, ACCOUNT);
  assert.equal(params.line_items[0].price_data.unit_amount, 6000, "$40/hour × 1.5 hours");
  assert.equal(params.metadata.kind, "booking");
  assert.equal(params.metadata.bookingId, result.bookingId);
  assert.match(params.success_url, /\/book\?booked=/);
  const b = db._get(`bookings-R01/${result.bookingId}`);
  assert.equal(b.status, "held");
  assert.equal(b.sessionId, "cs_test_1");
  assert.ok(db._get(`roomDays-R01/${DAY}`).intervals[0].holdExpiresAt > NOW);
});

test("Stripe failing releases the hold, so the time is open again", async () => {
  const { db, site } = world();
  const stripe = createFakeStripe({ fail: true });
  await assert.rejects(bookings.createBooking({ site, db, stripe, body: visitor(1, { offeringId: "paidConsult" }), now: NOW }), (e) => e.statusCode === 503);
  assert.deepEqual(db._get(`roomDays-R01/${DAY}`).intervals, []);
  stripe.state.fail = false;
  await bookings.createBooking({ site, db, stripe, body: visitor(2, { offeringId: "paidConsult" }), now: NOW });
});

function sessionEvent(type, bookingId, extra = {}) {
  return {
    id: `evt_${type}_${bookingId}`,
    type,
    account: ACCOUNT,
    data: { object: { id: "cs_test_1", payment_status: "paid", amount_total: 7500, currency: "usd", payment_intent: "pi_1", metadata: { kind: "booking", site: "room01890", bookingId }, ...extra } },
  };
}

test("the webhook confirms a paid booking once and sends the emails; expiry frees the time [R2.2, R3.1]", async () => {
  const { db, site } = world();
  const stripe = createFakeStripe();
  mail.sent.length = 0;
  const paid = await bookings.createBooking({ site, db, stripe, body: visitor(1, { offeringId: "paidConsult" }), now: NOW });
  const opts = { now: NOW + 60000, dbFor: () => db };
  const r = await handleConnectEvent(sessionEvent("checkout.session.completed", paid.bookingId), opts);
  assert.equal(r.status, "confirmed");
  assert.equal(r.confirmation.sent, true);
  const b = db._get(`bookings-R01/${paid.bookingId}`);
  assert.equal(b.status, "confirmed");
  assert.equal(b.amountTotal, 7500);
  assert.equal(db._get(`roomDays-R01/${DAY}`).intervals[0].holdExpiresAt, null);
  assert.match(mail.sent[0].body.text, /Paid: \$75\.00/);
  const dup = await handleConnectEvent(sessionEvent("checkout.session.completed", paid.bookingId), opts);
  assert.equal(dup.duplicate, true);
  assert.equal(mail.sent.length, 2, "sent once");

  const other = await bookings.createBooking({ site, db, stripe, body: visitor(2, { offeringId: "paidConsult", start: `${DAY}T12:00` }), now: NOW });
  const ex = await handleConnectEvent(sessionEvent("checkout.session.expired", other.bookingId), opts);
  assert.equal(ex.status, "expired");
  assert.deepEqual(db._get(`roomDays-R01/${DAY}`).intervals.map((i) => i.bookingId), [paid.bookingId]);
});

test("stale paid holds are swept and their time opens up", async () => {
  const { db, site } = world();
  const stripe = createFakeStripe();
  const held = await bookings.createBooking({ site, db, stripe, body: visitor(1, { offeringId: "paidConsult" }), now: NOW });
  const later = NOW + 40 * 60 * 1000;
  // Even before the sweep, a stale hold doesn't block.
  const consult = await bookings.readOffering(db, site, "consult");
  assert.ok((await bookings.openSlots(db, site, consult, DAY, { now: later })).slots.includes(`${DAY}T10:00`));
  assert.equal(await bookings.sweepStaleBookings(db, site, { now: later }), 1);
  assert.equal(db._get(`bookings-R01/${held.bookingId}`).status, "expired");
});

test("cancel frees the time; a cancelled booking can't be confirmed again [R4.2]", async () => {
  const { db, site } = world();
  const { bookingId } = await bookings.createBooking({ site, db, body: visitor(1), now: NOW });
  const r = await bookings.settleBooking(db, site, bookingId, "cancelled", { cancelledBy: "test" });
  assert.equal(r.changed, true);
  assert.deepEqual(db._get(`roomDays-R01/${DAY}`).intervals, []);
  await bookings.createBooking({ site, db, body: visitor(2), now: NOW });
  const upcoming = await bookings.upcomingBookings(db, site, { now: NOW });
  assert.deepEqual(upcoming.map((b) => [b.name, b.status, b.paid]), [["Visitor 2", "confirmed", false]]);
  assert.equal((await bookings.settleBooking(db, site, bookingId, "confirmed")).changed, false);
});

test("the .ics invite: TZID America/New_York with VTIMEZONE, escaped text, folded lines, CRLF [R3.1]", () => {
  const ics = bookingIcs(
    { id: "b1", offeringName: "Space rental", start: "2027-03-14T10:00", end: "2027-03-14T12:30", message: "Bring chairs; 10, maybe 12\nThanks" },
    { location: "38 Church St, Winchester", now: NOW },
  );
  assert.match(ics, /^BEGIN:VCALENDAR\r\n/);
  assert.match(ics, /BEGIN:VTIMEZONE\r\nTZID:America\/New_York/);
  assert.match(ics, /UID:b1@wl-events\.joed\.dev\r\n/);
  assert.match(ics, /DTSTART;TZID=America\/New_York:20270314T100000\r\nDTEND;TZID=America\/New_York:20270314T123000/);
  assert.match(ics, /DESCRIPTION:Bring chairs\\; 10\\, maybe 12\\nThanks/);
  assert.match(ics, /DTSTAMP:20270110T120000Z/);
  assert.ok(ics.split("\r\n").every((l) => Buffer.byteLength(l) <= 75));
  assert.equal(fold("x".repeat(80)), `${"x".repeat(75)}\r\n ${"x".repeat(5)}`);
});
