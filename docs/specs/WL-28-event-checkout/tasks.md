# WL-28: Event checkout: tasks

Work through these in order; tick each one in the PR. The ids in brackets are the requirements a task satisfies.
Don't start until Joe has approved the spec.

- [x] **1. Scaffold `packages/wl-events`.** Copy the server shape, `stripe-client.js` and `auth.js` from
  site-billing, and `sites.js` / `firebase.js` / `context.js` from wl-forms (or extract them; see "Copy or extract?"
  in the design). Use server-legos `mountLiveness()`, and `cmsCollection()` for every Firestore collection name, with
  a test that a QA prefix is applied. Add `/health`, a README and a port 3025 entry in the local stack. [R6.1]
- [x] **2. `WLEvent.ticketPrice`.** Add the numeric field and its editor label in web-legos `models.ts`, and a test
  that `fromFirestore` keeps it. [R1.1, R1.2]
- [x] **3. On-sale rules.** Add `isOnSale(event, now)` with America/New_York start times, shared by the service and
  the site. Unit tests: open, closed, draft, started, no price, DST boundary. [R2.1, R2.5, A4]
- [x] **4. Holds.** Implement `holdSpots` / `releaseHold` as a Firestore transaction on the event's counter, plus
  the stale-hold sweep. Tests use the Firestore emulator or a fake: a race for the last spot, no capacity, release
  on expiry. [R3.1–R3.4]
- [x] **5. Checkout endpoint.** Implement `POST /v1/checkout`: validate, hold, then create the session on the
  connected account with no application fee, card only, a 30-minute expiry, and success/cancel URLs back to the
  event. Release the hold if Stripe fails. Tests use a mocked Stripe. [R2.2, R2.3, R2.5]
- [x] **6. Availability endpoint.** Implement `GET /v1/events/:site/:eventId/availability`. [R3.5]
- [x] **7. Connect webhook.** Verify the signature; handle `checkout.session.completed` (paid) and
  `checkout.session.expired`; make it idempotent on the event id. Tests use signed fixtures. [R4.1, R4.2, R3.3]
- [x] **8. Confirmation email** through site-mail `/v1/send`, sent once per registration. [R4.3]
- [x] **9. Connect onboarding.** Add the onboarding-link and status endpoints. Check the account parameters against
  the current Stripe docs. [R5.1–R5.3]
- [x] **10. Deploy.** Add `deploy/compose/wl-events.yml` and `.env.example`, and a publish step that merges the
  GitHub secrets and `WL_EVENTS_ACCOUNTS_JSON` into `wl-events.env`. Register the app in the catalog and QA
  scripts. Don't hand-edit the host. [R6.1, R6.2]
- [x] **11. Site UI.** Add `getEventsClient()` in web-legos services. Build `TicketBox` (replacing `RegisterButton`
  when a ticket price is set), add the "You're in" state on `EventDetail`, and add the README and Storybook entry if
  `TicketBox` goes into web-legos. [R2.1, R2.4, R3.5]
- [x] **12. Integration tests on the QA preview** (replaces the manual end-to-end test in test mode, per Joe,
  4 Dec 2026): `tests/integration/wl-events.integration.test.mjs` checks the services against each other over
  HTTP (wl-events health, an event written through wl-cms and read by wl-events, checkout validation and its
  documented answer for the preview's Stripe configuration with the hold released, webhook signature refusal,
  wl-cms's private-collection guard). No simulated buyer, test payment or test connected account. Runs as the
  `integration` check through r2pen2/sdet. [R6.3]
- [x] **13. Change map.** Rebuild the WL-28 change map from the diff and note anything that differs from the
  proposed one. As built: https://claude.ai/artifact/6x3qFyAeqxwDH79sff9jML (proposed:
  https://claude.ai/artifact/Cnzy2dpLm7N7oFy2NB5TXW). Every planned piece was built. Not in the plan: the wl-cms
  private-collection guard, registrations keyed by the hold rather than the session, send-once emails, decimal
  prices in the editor, `saleStatus()` / `parseEventTimeInZone()` / `eventTicketPrice()`, a `stripeEvents`
  collection, wl-events' own Dockerfile and QA wiring, and “Get a spot” on event cards. Small departures: 31-minute
  holds, a `requireApiKey` option on `WlServiceClient`, and TicketBox in its own file.
