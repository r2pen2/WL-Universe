# @wl-universe/wl-events

Event ticket sales for WL sites (WL-28). Port **3025**, `wl-events.joed.dev`.

A visitor picks 1 to 4 spots on an event page. wl-events holds them, then sends the visitor to Stripe Checkout
**on the site owner's own connected Stripe account** (a direct charge with no application fee: the money is the
owner's, Joe's platform takes nothing). Stripe's Connect webhook marks the registration paid, and the buyer gets
a confirmation email from the site's own sender through site-mail.

Spec: [docs/specs/WL-28-event-checkout](../../docs/specs/WL-28-event-checkout/requirements.md).

## Endpoints

| Route | Who | What |
|---|---|---|
| `GET /health`, `GET /liveness` | anyone | `/health` says whether Stripe is configured and which sites are connected |
| `GET /v1/events/:site/:eventId/availability` | public | `{ onSale, reason, message, ticketPrice, capacity, taken, left, maxQuantity }` |
| `GET /v1/settings/:site` | public | `{ ok, policy }`: the storefront's cancellation policy (WL-40), `""` when none |
| `POST /v1/checkout` | public, 20/IP/15 min | body `{ site, eventId, quantity, name, email, returnOrigin? }` → `{ url }`; 400, 404, 409 (not on sale / sold out), 429, 503 (`stripe-not-configured`, or `stripe-error` when Stripe refuses; never 502, which Cloudflare would replace) |
| `POST /v1/webhooks/stripe` | Stripe | the **Connected accounts** webhook, raw body, signature checked |
| `POST /v1/connect/:site/onboarding-link` | operator key | Stripe-hosted onboarding link; body `{ "createAccount": true }` creates the account first if the site has none |
| `GET /v1/connect/:site/status` | operator key | `{ connected, chargesEnabled, payoutsEnabled, detailsSubmitted, currentlyDue, ... }` |
| `GET /v1/connect/:site/return`, `/refresh` | public | plain pages Stripe sends the owner back to |

The operator key is `Authorization: Bearer <WL_EVENTS_API_KEY>`.

## Data (Firestore, the site's wladminportal project)

Every collection name goes through server-legos `cmsCollection()`, so a QA preview (`CMS_COLLECTION_PREFIX`)
uses its own copies.

| Collection | Document |
|---|---|
| `storefrontSettings-<siteKey>/storefront` | the WLStorefrontSettings record (WL-40), read only: the policy goes in the confirmation email when it's set |
| `events-<siteKey>` | the WLEvent, read only (`ticketPrice` in USD, `capacity`, `startsAt`, `status`) |
| `registrations-<siteKey>` | one per checkout: `status` `held` → `paid` / `expired`, `quantity`, `name`, `email`, `sessionId` (`cs_…`), `holdExpiresAt`, `amountTotal`, `currency`, `paymentIntentId`, `stripeAccount`, `paidAt`, `checkedIn`, `confirmationSentAt` |
| `eventCounters-<siteKey>/<eventId>` | `{ held, paid }`: a hold is a transaction on this one document |
| `stripeEvents-<siteKey>/<evt id>` | Stripe events already handled (idempotency) |

Rules: an event is on sale when it's `open`, has a `ticketPrice` of at least $0.50, and hasn't started, reading
`startsAt` in America/New_York (`isOnSale()` in web-legos `api/events.js`, shared with the site). Spots taken =
paid + held; holds last 31 minutes (the Checkout Session's lifetime) and are released by the
`checkout.session.expired` webhook or a sweep every 5 minutes and on each availability read.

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
