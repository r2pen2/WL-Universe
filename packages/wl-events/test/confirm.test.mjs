// Task 8: the confirmation email's content (R4.3).
import test from "node:test";
import assert from "node:assert/strict";
import { createRequire } from "node:module";
import { useEnv, event } from "./helpers/setup.mjs";
const require = createRequire(import.meta.url);

useEnv();
const { buildConfirmationEmail } = require("../lib/confirm.js");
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
