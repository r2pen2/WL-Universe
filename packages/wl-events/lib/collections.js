// Every Firestore collection wl-events touches, through server-legos cmsCollection(), so a QA preview
// (CMS_COLLECTION_PREFIX=qa-pr-<n>-) reads and writes its own copies and never prod's.
// The Docker image keeps the repo layout (deploy/docker/wl-events.Dockerfile), so this path works in both.
const { cmsCollection } = require("../../server-legos/cmsCollections");

/** The site's events, as wl-cms stores v2 models: events-<siteKey>. */
const eventsCollection = (site) => cmsCollection(`events-${site.siteKey}`);
/** The storefront settings record (WL-40), written by admins through wl-cms: storefrontSettings-<siteKey>. */
const settingsCollection = (site) => cmsCollection(`storefrontSettings-${site.siteKey}`);
/** One document per checkout (a hold that becomes paid or expired). */
const registrationsCollection = (site) => cmsCollection(`registrations-${site.siteKey}`);
/** One document per event: { held, paid } spot counts, so a hold reads a single document. */
const countersCollection = (site) => cmsCollection(`eventCounters-${site.siteKey}`);
/** Stripe event ids already handled (webhook idempotency, R4.2). */
const stripeEventsCollection = (site) => cmsCollection(`stripeEvents-${site.siteKey}`);

module.exports = { eventsCollection, settingsCollection, registrationsCollection, countersCollection, stripeEventsCollection };
