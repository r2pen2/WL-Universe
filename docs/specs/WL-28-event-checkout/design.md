# WL-28: Event checkout: design

See [requirements.md](requirements.md). The visual version of this design, a change map showing where each piece fits
in the existing code, is the artifact "room01890 · WL-28 · Proposed change map".

## Shape

```
visitor ─► room01890 /events/:id ─► wl-events POST /v1/checkout ─► Stripe Checkout (on acct_ of the site)
                                         │ reads event (Firestore events-R01)
                                         │ holds spots (Firestore transaction, registrations-R01)
Stripe ── connect webhook ─────────────► wl-events POST /v1/webhooks/stripe ─► registration paid / hold released
                                                                             └► site-mail POST /v1/send (confirmation)
```

## New service: `packages/wl-events`

An Express service on port **3025**, at `wl-events.joed.dev`. It follows the layout of `site-billing` (Stripe) and
`wl-forms` (per-site Firestore through the wladminportal service account).

| File | Role | Reuses / modelled on |
|---|---|---|
| `server.js` | routes, raw-body webhook route, rate limit, `/health` | `site-billing/server.js`; **reuses** server-legos `mountLiveness()` |
| `lib/stripe-client.js` | Stripe singleton from `WL_EVENTS_STRIPE_SECRET_KEY` | copy of `site-billing/lib/stripe-client.js` (20 lines) |
| `lib/sites.js`, `lib/firebase.js`, `lib/context.js` | site → siteKey, `getDbForSite()`, `resolveSiteMiddleware` | copies of the wl-forms files, plus the connected account |
| (every Firestore name) | `events-R01`, `registrations-R01`, … | **reuses** server-legos `cmsCollection()`, so QA previews (CMS_COLLECTION_PREFIX) never touch prod data |
| `lib/events.js` | read one event from `events-<siteKey>`; `isOnSale()` | reuses web-legos `api/events.js` rules (status, start) |
| `lib/holds.js` | `holdSpots()` and `releaseHold()` in a Firestore transaction | new |
| `lib/checkout.js` | `createCheckout()`: validate → hold → `stripe.checkout.sessions.create({...}, {stripeAccount})` | new |
| `lib/webhooks.js` | `constructEvent()`, `handleConnectEvent()`; idempotency via `processed-events` doc | modelled on `site-billing/lib/webhooks.js` |
| `lib/connect.js` | `onboardingLink(site)`, `accountStatus(site)` | new |
| `lib/confirm.js` | confirmation email | calls `site-mail` `/v1/send`, like `site-billing/lib/taxReport.js` |
| `lib/auth.js` | operator API key for `/v1/connect/*` | copy of `site-billing/lib/auth.js` |

### Endpoints

- `POST /v1/checkout`, public and rate-limited. Body `{ site, eventId, quantity, name, email }`. Returns
  `{ url }`, or `{ error }` with 409 (sold out / not on sale) or 400.
- `GET /v1/events/:site/:eventId/availability`, public. Returns `{ onSale, capacity, taken, left }`.
- `POST /v1/webhooks/stripe`: Connect webhook (events on connected accounts), with a raw body.
- `POST /v1/connect/:site/onboarding-link` and `GET /v1/connect/:site/status`, operator key only.

### Data

`registrations-<siteKey>` (Firestore, wladminportal), one document per checkout session:

| Field | Notes |
|---|---|
| `id` | the Checkout Session id (`cs_…`) |
| `eventId` | → `events-<siteKey>` |
| `status` | `held` → `paid`, or `held` → `expired` (`refunded` comes in WL-30) |
| `quantity` | 1–4 |
| `name`, `email` | the buyer |
| `amountTotal`, `currency` | from Stripe, in cents |
| `holdExpiresAt` | session `expires_at`, about 30 min |
| `paymentIntentId`, `stripeAccount` | for WL-30 refunds |
| `createdAt`, `paidAt`, `checkedIn` | `checkedIn` is false until WL-29 |

A per-event counter document `eventCounters-<siteKey>/<eventId>` holds `{ held, paid }` so the transaction reads one
document. Taken = paid + unexpired holds. A sweep on each availability read (and every 5 minutes) expires stale
holds, in case Stripe's `checkout.session.expired` webhook is late.

`WLEvent` gains one numeric field, `ticketPrice` (USD), in `numbers`. `price` stays as display text.

### Site → account mapping

A GitHub variable `WL_EVENTS_ACCOUNTS_JSON`, e.g. `{"room01890":"acct_123"}`. It isn't secret. It's merged into
`wl-events.env` on deploy, like site-billing's client catalogue. Test mode uses a test connected account.

### Secrets

GitHub secrets `WL_EVENTS_STRIPE_SECRET_KEY` and `WL_EVENTS_STRIPE_WEBHOOK_SECRET`. The service reuses
`SITE_MAIL_API_KEY` from site-mail.env the same way site-billing does.

### room01890 site

- `RegisterButton` (WL-27) becomes `TicketBox`: when `ticketPrice` is set and availability says it's on sale, it
  shows quantity, name and email, the price total, spots left, and a "Get a spot" button. Otherwise it falls back to
  WL-27's `registerUrl` link.
- `EventDetail` shows "You're in, check your email" when it's opened with `?registered=<session id>`.
- web-legos `api/services.ts` gains `getEventsClient()` / `configureEventsClient()`, the same `WlServiceClient`
  pattern as forms and auth.

### Times

`isOnSale()` reads `startsAt` as America/New_York (requirement A4), using `Intl` rather than the browser's time
zone, because the server runs in UTC.

## Copy or extract?

`stripe-client.js`, `auth.js`, and the site-mail sender (`sendEmail` in `site-billing/lib/taxReport.js`) would be
the third copies in the repo. The plan is to copy them, because they're small and that keeps WL-28 away from
site-billing. The alternative is to move them into server-legos first and point site-billing at them. That's cleaner,
but it touches a service that bills clients. **Joe to choose.**

## Risks

- **Connect account controller settings.** Stripe's current API expresses "Standard" through `controller` settings
  on the account. The implementer must check the exact parameters against the Stripe docs at build time; don't
  copy them from memory.
- **Webhook ordering.** `completed` can arrive after `expired` for slow payment methods. Card-only checkout
  (`payment_method_types: ['card']`, plus Apple Pay and Google Pay through card) avoids delayed methods.
- **Abuse of the public checkout endpoint.** Holds tie up spots for 30 minutes. Mitigations: a rate limit per IP, a
  maximum of 4 spots per session, and at most 2 open holds per email per event.
