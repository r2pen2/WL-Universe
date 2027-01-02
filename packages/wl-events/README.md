# @wl-universe/wl-events

Event ticket sales for WL sites (WL-28). Port **3025**, `wl-events.joed.dev`.

A visitor picks 1 to 4 spots on an event page. wl-events holds them, then sends the visitor to Stripe Checkout
**on the site owner's own connected Stripe account** (a direct charge with no application fee: the money is the
owner's, Joe's platform takes nothing). Stripe's Connect webhook marks the registration paid. The buyer then gets
a confirmation email that's their record of the purchase (event, date, place, spots, total paid, order reference),
and the site's owner gets one for every sale (buyer, spots, amount, spots sold so far, roster link; replying writes
to the buyer). Both come from the site's own sender through site-mail, each once; a retry sends only what failed.

Bookings (WL-39): visitors book an offering (WL-40, e.g. a consultation or space rental) at an open time on the
site's `/book` page. Free offerings are confirmed at once; priced ones go through the same Stripe Checkout and
webhook. The visitor and Heidi each get an email with a calendar invite (.ics).

Specs: [WL-28](../../docs/specs/WL-28-event-checkout/requirements.md),
[WL-39](../../docs/specs/WL-39-bookings/requirements.md).

## Endpoints

| Route | Who | What |
|---|---|---|
| `GET /health`, `GET /liveness` | anyone | `/health` says whether Stripe is configured and which sites are connected |
| `GET /v1/events/:site/:eventId/availability` | public | `{ onSale, reason, message, ticketPrice, capacity, taken, left, maxQuantity }` |
| `GET /v1/settings/:site` | public | `{ ok, policy }`: the storefront's cancellation policy (WL-40), `""` when none |
| `POST /v1/checkout` | public, 20/IP/15 min | body `{ site, eventId, quantity, name, email, returnOrigin? }` → `{ url }`; 400, 404, 409 (not on sale / sold out), 429, 503 (`stripe-not-configured`, or `stripe-error` when Stripe refuses; never 502, which Cloudflare would replace) |
| `GET /v1/bookings/:site/slots?offering=&date=&minutes=` | public | `{ slots: ["YYYY-MM-DDTHH:MM"], minutes, price }`; `minutes` only for offerings priced per hour (space rental) |
| `POST /v1/bookings` | public, 20/IP/15 min | body `{ site, offeringId, start, minutes?, name, email, message?, returnOrigin? }` → `{ confirmed: true, bookingId }` (free) or `{ url, bookingId }` (Checkout); 400, 404, 409 (time no longer open, `reason`), 429 (2 open bookings per email), 503 |
| `GET /v1/bookings/:site` | site admin | upcoming bookings, soonest first |
| `POST /v1/bookings/:site/:id/cancel` | site admin | cancels and frees the time (refunds stay in Stripe) |
| `GET /v1/events/:site/:eventId/roster` | site admin | roster (WL-29): `{ event, registrations: [{ id, name, email, quantity, status, paidAt, amountTotal, amountRefunded, checkedIn, ... }], counts: { capacity, paid, held, left, checkedIn, refunded, cancelled } (spots), policy }`; expired holds left out |
| `POST /v1/events/:site/:eventId/registrations/:id/check-in` | site admin | body `{ checkedIn: boolean }` → `{ registration }`; paid registrations only (409) |
| `POST /v1/events/:site/:eventId/registrations/:id/cancel` | site admin | body `{ refund: boolean }` (WL-30): frees the spots; with `refund`, a full refund (what's left of the payment) on the connected account first → `{ registration, refundId }`; 409 for an open checkout, 503 `stripe-error` when Stripe refuses |
| `POST /v1/events/:site/:eventId/refund-all` | site admin | refunds every `paid` registration of a **cancelled** event (409 `not-cancelled` otherwise), not ones already cancelled without a refund → `{ refunded, failed: [{ id, name, error }] }` |
| `POST /v1/webhooks/stripe` | Stripe | the **Connected accounts** webhook, raw body, signature checked |
| `POST /v1/connect/:site/onboarding-link` | operator key | Stripe-hosted onboarding link; body `{ "createAccount": true }` creates the account first if the site has none |
| `GET /v1/connect/:site/status` | operator key | `{ connected, chargesEnabled, payoutsEnabled, detailsSubmitted, currentlyDue, ... }` |
| `GET /v1/connect/:site/return`, `/refresh` | public | plain pages Stripe sends the owner back to |

Rate limits count each visitor by Cloudflare's `CF-Connecting-IP` (an IPv6 visitor by its /64), or by the
connection's address when the request didn't come through Cloudflare: [lib/visitor.js](lib/visitor.js).

The operator key is `Authorization: Bearer <WL_EVENTS_API_KEY>`. A **site admin** sends
`X-Firebase-Auth: Bearer <Firebase ID token>`; wl-events asks wl-auth's `GET /whoami` who that is and needs the
`events` permission (or `op`). The operator key works there too.

## Data (Firestore, the site's wladminportal project)

Every collection name goes through server-legos `cmsCollection()`, so a QA preview (`CMS_COLLECTION_PREFIX`)
uses its own copies.

| Collection | Document |
|---|---|
| `storefrontSettings-<siteKey>/storefront` | the WLStorefrontSettings record (WL-40), read only: the policy goes in the confirmation email when it's set |
| `events-<siteKey>` | the WLEvent, read only (`ticketPrice` in USD, `capacity`, `startsAt`, `status`) |
| `registrations-<siteKey>` | one per checkout: `status` `held` → `paid` / `expired` (or `refunded`, when Stripe's refund event comes first), then `paid` → `refunded` / `cancelled` (WL-30; both free the spots, and `cancelled` → `refunded` stays free), `quantity`, `name`, `email`, `sessionId` (`cs_…`), `holdExpiresAt`, `amountTotal`, `currency`, `paymentIntentId`, `stripeAccount`, `paidAt`, `checkedIn`, `checkedInAt`, `confirmationSentAt` (buyer's email), `ownerNotifiedAt` (owner's; `null` = owed, missing = confirmed before owners were emailed); after a refund or cancel `refundId`, `amountRefunded` (cents), `refundedAt`, `refundSource` (`admin` / `stripe`), `cancelledAt`, `cancelledBy` |
| `eventCounters-<siteKey>/<eventId>` | `{ held, paid }`: a hold is a transaction on this one document |
| `stripeEvents-<siteKey>/<evt id>` | Stripe events already handled (idempotency) |
| `offerings-<siteKey>`, `siteContacts-<siteKey>` | read only: the WLOffering (price, unit, length, `usesRoom`, `active`); Heidi's address for booking and ticket sale emails (first "form messages go to", else first email) and the room's address |
| `bookings-<siteKey>` | one per booking: `offeringId`, `offeringName`, `start`/`end` (New York wall clock), `usesRoom`, `status` `held` → `confirmed` / `expired` / `cancelled`, `name`, `email`, `message`, `amount`, `amountTotal`, `sessionId`, `holdExpiresAt`, `confirmationSentAt`, `ownerNotifiedAt` |
| `roomDays-<siteKey>/<YYYY-MM-DD>` | `{ intervals: [{ start, end, bookingId, usesRoom, holdExpiresAt }] }`: a booking is a transaction on its day's document (plus a read of the site's events) |

wl-cms refuses `registrations`, `eventCounters`, `stripeEvents`, `bookings` and `roomDays`, so the public CMS key
can't read them.

Rules: an event is on sale when it's `open`, has a `ticketPrice` of at least $0.50, and hasn't started, reading
`startsAt` in America/New_York (`isOnSale()` in web-legos `api/events.js`, shared with the site). Spots taken =
paid + held; holds last 31 minutes (the Checkout Session's lifetime) and are released by the
`checkout.session.expired` webhook or a sweep every 5 minutes and on each availability read.

Booking rules (web-legos `api/booking.js`, shared with the site): starts on a 30-minute grid inside the opening
hours (WL-40), at least 2 hours and at most 60 days ahead. Events and every booking block the time (one room,
one Heidi). Length is the offering's default, or the visitor's pick in half-hour steps when it's priced per hour.
Price: per booking, or per hour × hours, from the stored offering.

Refunds (WL-30): a refund from the roster is a full refund of the direct charge on the site's connected
account. A refund Heidi makes in her own Stripe dashboard arrives as `charge.refunded` on the Connect webhook:
a full refund marks the registration `refunded` and frees its spots (or cancels a booking and frees its time);
a partial one only records `amountRefunded`. Events can arrive in any order: a refund that comes before
`checkout.session.completed` still ends as `refunded`. `amountRefunded` is always the total refunded so far.
Not handled: `refund.failed` (a bank rejecting a refund days later); Stripe tells the account owner. Cancelling an event doesn't refund anyone by itself; the roster's
"Refund everyone" does, once the event's status is `cancelled`. The storefront's refund policy (WL-40) is shown
on the roster as a reminder and never blocks an admin.

## Configuration

`/opt/services/data/app-env/wl-events.env`, written by the deploy (`publish-app-images.yml`, "Stripe and mail env
for wl-events"). See [deploy/compose/wl-events.env.example](../../deploy/compose/wl-events.env.example).

| Variable | From |
|---|---|
| `WL_EVENTS_STRIPE_SECRET_KEY` | GitHub secret: Joe's platform key (not site-billing's) |
| `WL_EVENTS_STRIPE_WEBHOOK_SECRET` | GitHub secret: signing secret of the Connected-accounts webhook endpoint |
| `WL_EVENTS_ACCOUNTS_JSON` | GitHub variable, e.g. `{"room01890":"acct_123"}` |
| `SITE_MAIL_API_KEY` | copied from site-mail.env |
| `WL_EVENTS_API_KEY` | generated on the first deploy |
| `WL_AUTH_API_KEY` | copied from wl-auth.env (bookings admin routes); `WL_AUTH_URL` defaults to `https://wl-auth.joed.dev` |

Without the Stripe values the service still starts: `/health` reports it, checkout answers 503 and webhooks are
refused. `WL_EVENTS_REQUIRE_TEST_MODE=true` (set on QA previews) refuses any key that isn't `sk_test_`.

Stripe API version `2024-06-20`, `stripe` 16.12 (pinned like site-billing). The connected account is created
with controller properties equal to a Standard account: full Dashboard, the owner pays Stripe's fees, Stripe
collects their details and covers losses.

## Run and test

```powershell
npm test -w @wl-universe/wl-events          # unit tests: fake Firestore, mocked Stripe, signed webhook fixtures
npm run stack                               # starts wl-events too when WL_EVENTS_API_KEY is in deploy/local/.env
stripe listen --forward-connect-to localhost:3025/v1/webhooks/stripe   # test-mode Connect webhooks locally
```

The service loads `../server-legos/*.js` and `../web-legos/api/events.js` directly, so its Docker image
([deploy/docker/wl-events.Dockerfile](../../deploy/docker/wl-events.Dockerfile)) keeps the repo layout. Keep
`web-legos/api/events.js` free of imports.
