import { createRequire } from "node:module";
import { createFakeFirestore } from "./fake-firestore.mjs";

const require = createRequire(import.meta.url);


export const ACCOUNT = "acct_TESTroom01890";
// Fixed "now": Jan 10 2027, noon UTC. Events below start Jan 20 2027 at 7 PM New York time.
export const NOW = Date.parse("2027-01-10T12:00:00Z");

/** Env for a configured service (test keys only; nothing real). */
export function useEnv(extra = {}) {
  process.env.WL_EVENTS_ACCOUNTS_JSON = JSON.stringify({ room01890: ACCOUNT });
  process.env.WL_EVENTS_STRIPE_SECRET_KEY = "sk_test_fake_for_unit_tests";
  process.env.WL_EVENTS_STRIPE_WEBHOOK_SECRET = "whsec_test_fake_for_unit_tests";
  delete process.env.CMS_COLLECTION_PREFIX;
  delete process.env.WL_EVENTS_REQUIRE_TEST_MODE;
  delete process.env.SITE_MAIL_API_KEY;
  Object.assign(process.env, extra);
}

export function event(overrides = {}) {
  return {
    title: "Mahjong Tournament",
    startsAt: "2027-01-20T19:00",
    endsAt: "2027-01-20T22:00",
    location: "Room 01890, Winchester",
    price: "$20 entry",
    status: "open",
    capacity: 4,
    ticketPrice: 20,
    ...overrides,
  };
}

/** A fake Firestore with one event (events-R01/<id>) and the site record for room01890. */
export function world(eventOverrides = {}, id = "ev1") {
  const db = createFakeFirestore();
  db._put(`events-R01/${id}`, event(eventOverrides));
  const { getSite } = require("../../lib/sites.js");
  const site = getSite("room01890");
  return { db, site, eventId: id };
}
