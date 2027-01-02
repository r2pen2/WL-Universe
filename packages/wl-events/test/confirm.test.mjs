// Task 8: the confirmation email's content (R4.3).
import test from "node:test";
import assert from "node:assert/strict";
import { createRequire } from "node:module";
import { useEnv, event } from "./helpers/setup.mjs";
const require = createRequire(import.meta.url);

useEnv();
const { buildConfirmationEmail, buildSaleEmail } = require("../lib/confirm.js");
const { getSite } = require("../lib/sites.js");

test("is from the site's own sender, to the buyer, with the event details [R4.3]", () => {
  const mail = buildConfirmationEmail(getSite("room01890"), event(), { name: "Ada", email: "ada@example.com", quantity: 1, amountTotal: 2000, currency: "usd" });
  assert.equal(mail.site, "room01890");
  assert.equal(mail.to, "ada@example.com");
  assert.equal(mail.subject, "You're in: Mahjong Tournament");
  assert.match(mail.text, /1 spot at Mahjong Tournament/);
  assert.match(mail.text, /Wednesday, January 20, 2027 · 7:00 PM – 10:00 PM/);
  assert.match(mail.text, /Room 01890, Winchester/);
  assert.match(mail.text, /\$20\.00/);
});

test("escapes HTML from the buyer and the event", () => {
  const mail = buildConfirmationEmail(getSite("room01890"), event({ title: "<b>x</b>" }), { name: "<script>", email: "a@example.com", quantity: 2 });
  assert.doesNotMatch(mail.html, /<script>|<b>x<\/b>/);
});

const sale = { id: "reg123", eventId: "ev1", name: "Ada", email: "ada@example.com", quantity: 2, amountTotal: 4000, currency: "usd", paidAt: "2027-01-06T01:30:00.000Z" };
const contacts = { ownerEmail: "owner@example.com", address: "1 Main St\nWinchester, MA" };

test("the buyer's email is a record of the purchase: total, date paid, place and order reference", () => {
  const mail = buildConfirmationEmail(getSite("room01890"), event({ location: "" }), sale, null, contacts);
  for (const line of ["Event: Mahjong Tournament", "Where: 1 Main St, Winchester, MA", "Spots: 2", "Total paid: $40.00", "Order reference: reg123"]) {
    assert.ok(mail.text.split("\n").includes(line), line);
  }
  // 01:30 UTC on the 6th is the evening of the 5th at the venue.
  assert.match(mail.text, /Paid on: January 5, 2027.*8:30/);
  assert.match(mail.html, /reg123/);
  assert.doesNotMatch(mail.text, /receipt|tax/i);
});

test("the owner's email has the sale, the buyer, spots sold and the roster link, and replies to the buyer", () => {
  const site = getSite("room01890");
  const mail = buildSaleEmail(site, event(), sale, contacts, { capacity: 8, paid: 5 });
  assert.equal(mail.site, "room01890");
  assert.equal(mail.to, "owner@example.com");
  assert.equal(mail.replyTo, "ada@example.com");
  assert.equal(mail.subject, "Ticket sale: Mahjong Tournament, 2 spots (Ada)");
  for (const line of ["Name: Ada", "Email: ada@example.com", "Spots: 2", "Total paid: $40.00", "Spots sold so far: 5 of 8", "Roster: https://room01890.com/admin/events/ev1/roster"]) {
    assert.ok(mail.text.split("\n").includes(line), line);
  }
  assert.match(mail.text, /When: Wednesday, January 20, 2027 · 7:00 PM/);
  assert.match(buildSaleEmail(site, event(), sale, contacts, { capacity: null, paid: 5 }).text, /Spots sold so far: 5\n/);
  assert.doesNotMatch(buildSaleEmail(site, event(), { ...sale, name: "<script>" }, contacts).html, /<script>/);
  assert.equal(buildSaleEmail(site, event(), sale, {}), null);
});
