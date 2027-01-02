// Reads one event from the site's wl-cms collection and applies the shared on-sale rules.
// The rules live in web-legos (api/events.js) so the site and this service agree; see collections.js
// for why the relative path works in the Docker image too.
const shared = require("../../web-legos/api/events.js");
const { eventsCollection } = require("./collections");

/** The stored event (events-<siteKey>/<eventId>) with its id, or null. */
async function readEvent(db, site, eventId) {
  if (!eventId || typeof eventId !== "string" || eventId.includes("/")) return null;
  const snap = await db.collection(eventsCollection(site)).doc(eventId).get();
  if (!snap.exists) return null;
  return { ...snap.data(), id: snap.id };
}

/** Capacity as a positive whole number, or null for no limit (R3.4). */
function eventCapacity(event) {
  const n = Number(event?.capacity);
  return Number.isFinite(n) && n > 0 ? Math.floor(n) : null;
}

/** Ticket price in cents, from the stored event only (R2.3). */
function ticketPriceCents(event) {
  const price = shared.eventTicketPrice(event);
  return price === null ? null : Math.round(price * 100);
}

const SALE_MESSAGES = {
  status: "This event isn't taking registrations.",
  "no-price": "This event doesn't sell tickets online.",
  "no-start": "This event doesn't have a date yet, so tickets aren't on sale.",
  started: "Ticket sales for this event have closed.",
  "sold-out": "This event is sold out.",
  "not-connected": "Online ticket sales aren't set up for this site yet.",
};

module.exports = {
  readEvent,
  eventCapacity,
  ticketPriceCents,
  saleStatus: shared.saleStatus,
  eventStatus: shared.eventStatus,
  isOnSale: shared.isOnSale,
  formatEventWhen: shared.formatEventWhen,
  EVENT_TIME_ZONE: shared.EVENT_TIME_ZONE,
  SALE_MESSAGES,
};
