# Site-Billing — Stripe-native hosting retainers

Thin microservice that maps WL apps → Stripe Subscriptions, exposes the
**Stripe Customer Portal**, and enforces unpaid sites (Traefik soft-block →
compose hard-stop).

Public host: **`billing.joed.dev`**

## Architecture

- Catalog: [`deploy/billing/sites.json`](../deploy/billing/sites.json)
- Service: [`packages/site-billing`](../packages/site-billing)
- Compose: [`deploy/compose/site-billing.yml`](../deploy/compose/site-billing.yml)
- Host compose agent: [`scripts/billing/enforce-compose.mjs`](../scripts/billing/enforce-compose.mjs)

Stripe owns payment UX (Customer Portal) and is the record of which subscription
pays for which site. This service reads that mapping and owns shutoff.

## Who pays for which site (Stripe subscription metadata)

The record is the **subscription**. Each Stripe subscription that pays for hosting carries metadata:

| Key | Value |
|-----|-------|
| `site_ids` | Comma-separated catalog site ids it pays for: the paying site plus the sites billed with it, e.g. `a-new-day-coaching,a-new-day-coaching-crm` or `boston-mixtape,talk-about-dreams`. |
| `wlSiteId` | The paying site (one of `site_ids`). |

Join links create subscriptions with both keys (Stripe Checkout `subscription_data.metadata`), and the
admin page edits them. Both read (and can be edited by hand) in the Stripe Dashboard.

- A site is linked to the subscription whose `site_ids` contains it. Its customer, and the billing email,
  come from that subscription. An older subscription with only `wlSiteId` counts as `site_ids=<wlSiteId>`.
- Any price counts: older manual subscriptions may be on other prices.
- Sites with `billedWith` ride on their parent's subscription (`a-new-day-coaching-crm` with
  `a-new-day-coaching`). They're listed in its `site_ids` but follow the parent either way.
- A site claimed by two subscriptions goes to the live one (not ending), then the newest. The admin page
  flags the other live one as a conflict. Cancelled ones don't count as conflicts. Stripe won't edit them.
- Customer metadata isn't used for this.

[`lib/stripe-directory.js`](../packages/site-billing/lib/stripe-directory.js) lists every subscription
(paginated, `status=all`, customer expanded for name and email), except ones that ended more than 90 days
ago. It caches them in memory and in `<SITE_BILLING_STATE_DIR>/stripe-directory.json`.
[`lib/catalog.js`](../packages/site-billing/lib/catalog.js) lays them over the catalog, so join links, the
portal, webhooks, reconcile and enforcement all see Stripe's answer. The cache is refreshed at startup, on
every reconcile (hourly and `POST /v1/reconcile`), on `customer.subscription.*` webhooks and after every
admin action.

**Fallback.** A site that no subscription names still uses the `stripeCustomerId` (and
`subscriptionStartsAt`) that the deploy merges into the live catalog from the `SITE_BILLING_CLIENTS_JSON`
secret ([`merge-private-clients.mjs`](../scripts/billing/merge-private-clients.mjs)). Its subscription is
that customer's best one: live before ending before ended, then on the shared price, then newest. Its email
prefills *Start subscription*, and join links already sent need that customer id. The admin's *Link catalog
customers' subscriptions* button turns the fallback into metadata once (below).

## Admin page: `billing.joed.dev/admin`

Behind the joed.dev SSO. One table of every site. Its Billing column shows the state:

- **linked**: subscription status, amount/interval, customer email and name, period end, sub/customer ids;
- **exempt** (`exempt: true`, e.g. `talk-about-dreams`): no link action, but *Unlink* if one is linked anyway;
- **rider of X** (`billedWith`): follows X's subscription;
- **not linked**: only the catalog fallback names a customer (and that customer's subscription, if any);
- **not signed up**: nothing yet. Use *Start subscription*.

Conflicts (another live subscription also claims the site) show in red. Actions:

| Action | What it does |
|--------|--------------|
| Link subscription | Opens a picker of every Stripe subscription in the directory: customer name/email, status, amount/interval, current period end, and the sites it already names. Picking one adds the site **and its riders** to that subscription's `site_ids` (merged with the sites already there) and sets `wlSiteId` if it had none. It also removes them from every other live subscription's metadata. Nothing is cancelled. If the old subscription then pays for nothing, a warning says to cancel it in Stripe. Not for riders or exempt sites, or ended subscriptions. |
| Unlink | Removes the site and its riders from every live subscription's `site_ids` (and `wlSiteId`). The subscription itself isn't changed or cancelled. |
| Start subscription | For a site that isn't a rider, isn't exempt and has no live linked subscription. Joe types the client's email (prefilled from the fallback customer). The server answers with a plan: the Stripe customer it will use (an existing one with that email, preferring the fallback customer, or a new one named after the site), the price, `days_until_due` 7, any trial end from `subscriptionStartsAt`, and the **exact email** (To, Cc, Reply-To, subject, body). The page shows it; *Start subscription and send the invoice* confirms. Details below. |
| Open portal | A Stripe Customer Portal session for the site's customer. |
| Reconcile now | `reconcileFromStripe()`: re-reads subscriptions and statuses. |
| Link catalog customers' subscriptions | The backfill: for each site whose fallback customer (SITE_BILLING_CLIENTS_JSON) has **exactly one** live subscription that names no site yet, adds the site (and riders) to its `site_ids`. Lists what it would do, and what it skips and why (no live subscription / several / already names other sites), then asks. |

**Start subscription, on confirm** ([`lib/start-subscription.js`](../packages/site-billing/lib/start-subscription.js)):
1. Finds or creates the customer, then creates the subscription on the site's price with
   `collection_method: send_invoice`, `days_until_due: 7`, metadata `wlSiteId` + `site_ids` (the site and
   its riders, so it's linked at once), `payment_settings.save_default_payment_method: on_subscription`
   (paying saves the card; see *Save card, then autopay* below), `trial_end` when `subscriptionStartsAt` is
   more than two days off, and `expand: ["latest_invoice"]`. Idempotency keys (site + email + 10-minute window) make a double
   click one customer and one subscription.
2. Claims the first invoice id (so the `invoice.finalized` webhook won't email it too), then finalizes it
   if it's a draft. It does **not** call Stripe's *send invoice*.
3. Emails the client our own message through site-mail (sender profile `billing`, billing@joed.dev):
   To the client, **Cc joe@joed.dev and billing@joed.dev**, Reply-To joe@joed.dev. The message gives the
   amount, the due date and the Stripe hosted invoice link to pay, and says plainly that paying saves
   their card for automatic monthly payments, which they can change or cancel through the Stripe billing
   portal or by replying. Signed by Joe. With a trial (nothing due yet) it's a short "your hosting
   subscription starts on <date>" email with the same Cc.
4. Shows links to the subscription and the invoice in the Stripe Dashboard (with `/test/` for test mode)
   and the client's payment page, and re-reads Stripe so the row shows as linked.

It refuses in read-only mode (409), when site-mail isn't configured (`SITE_MAIL_API_KEY`; refused at the
plan step, before anything is created), when the site already has a live linked subscription, and for
riders and exempt sites. If the email fails after the subscription exists, the page says so and gives the
payment link so Joe can forward it.

If *Email finalized invoices to customers* is on in Stripe's settings (Settings → Billing → Subscriptions
and emails), the client also gets Stripe's own invoice email. With the autopay below, that setting can be
off.

### Save card, then autopay ([`lib/autopay.js`](../packages/site-billing/lib/autopay.js))

These apply to send_invoice subscriptions that carry our metadata (`wlSiteId` / `site_ids`). That
includes older bootstrap-made ones. Both handlers are idempotent across webhook retries, and both do
nothing in read-only mode.

- **`invoice.paid`** (an amount was actually paid):
  1. Make sure the subscription has a `default_payment_method`. Stripe sets it when
     `save_default_payment_method=on_subscription`. If it didn't, take the payment method the invoice was
     paid with (its PaymentIntent, else its charge), but only if it's a reusable type (card, Link, bank
     debit) attached to the customer.
  2. Switch the subscription to `collection_method: charge_automatically`, with an idempotency key per
     subscription and invoice, so later months charge the card. A retry sees `charge_automatically` and
     does nothing.
  3. If there's no reusable method (bank transfer, a one-off payment, marked paid), the subscription stays
     on send_invoice. It's logged, and Joe gets one email (To joe@joed.dev, Cc billing@): "[Billing] <site>
     paid but no card saved; next invoice won't auto-charge".
- **`invoice.finalized`**: for an open invoice with an amount due, on a subscription that is still
  send_invoice, email the client the hosted invoice link. It uses the Start template, the same Cc and
  Reply-To, and the subject "invoice for $…". This covers the first real invoice after a trial and each
  month of a subscription that never got a card.
  - Invoice ids are claimed in `<state dir>/invoice-emails.json` before sending. The Start flow claims its
    own first invoice, so one invoice is never emailed twice.
  - A failed send releases the claim and answers the webhook with 400, so Stripe retries.

Both events must be on the live webhook endpoint. `scripts/billing/bootstrap-stripe.mjs` registers
`invoice.paid` and `invoice.finalized` (plus the subscription and payment-failed events). The
site-billing deploy runs bootstrap, and bootstrap adds any missing events to the existing
`billing.joed.dev/v1/webhooks/stripe` endpoint (unless it already listens to `*`). So the next
site-billing deploy updates it, with no manual step. Previews have no webhook, so neither handler runs
there.

The join route (`/join/<site>/<token>`) still works for links already sent, but the page no longer shows
join links.

Anything that writes to Stripe shows what it will change and asks first (the API returns a plan unless
the request has `confirm: true`). Routes: `GET /admin/api/sites` (rows + picker list),
`POST /admin/api/start {site, email}`, `/link {site, subscription}`, `/unlink {site}`, `/backfill`, `/portal-session {site}`,
`/reconcile`.

Auth: the `site-billing-admin` Traefik router (`Host(billing.joed.dev) &&
PathPrefix(/admin)`) carries `sso@file` (r2pen2/it); `/join`, `/paused`, the
webhook and the Bearer `/v1/*` API stay on the public router, which strips
`X-Auth-Request-Email`. **Who may open it is Lumos**: the `billing` app in
r2pen2/it `lumos/lumos.json` (or the admin tab on access.joed.dev; Lumos admins
get every app). sso@file asks access.joed.dev on every request, so the app keeps
no email list of its own; it only serves the exact `/admin` path and requires
the `X-Auth-Request-Email` the SSO sets. Refusals are 404, never 401/403,
because the SSO chain turns those into a sign-in redirect loop. POSTs must be
JSON with an `Origin` matching the host (CSRF).

## Read-only mode (`SITE_BILLING_READ_ONLY=true`)

Read-only mode only reads Stripe. It's for showing real data where nothing may change:

- `/admin/api/start`, `/link`, `/unlink`, `/backfill` and `/portal-session` answer **409** "read-only preview".
  The page shows a banner and disables those buttons. Reading the table and *Reconcile now* still work
  (reconcile only reads Stripe and updates this service's own state).
- `/join/...` (links already sent) refuses (409) instead of opening Checkout.
- `POST /v1/subscribe` refuses, and `POST /v1/tax-report` refuses `send: true`.
- The scheduled monthly tax email doesn't send.
- Enforcement doesn't write Traefik blocks.

## Trying it on a PR

The preview `pr-<n>-site-billing.joed.dev/admin` is behind the same SSO.
[`scripts/qa/site-billing-qa-env.mjs`](../scripts/qa/site-billing-qa-env.mjs) (qa-preview step
"site-billing Stripe test settings") sets it up in one of two modes:

**Read-only live**, when the GitHub secret `SITE_BILLING_QA_STRIPE_READ_KEY` is set:

1. The key must be a restricted live key (`rk_live_...`), and must **prove it can't write**. The script
   sends a harmless write (`POST /v1/customers/cus_doesnotexist` with a metadata param) and needs
   **HTTP 403** back. Any other answer and the key isn't used: a `::warning::` and the test-mode setup
   below. A 404 `resource_missing` means the key could write.
2. The preview's catalog is this PR's `deploy/billing/sites.json`, plus `SITE_BILLING_CLIENTS_JSON`
   (merged with `merge-private-clients.mjs`), plus `product.stripePriceId` / `stripeProductId` from the
   prod catalog on the runner host (`/opt/services/apps/site-billing/catalog/sites.json`, read with sudo,
   never printed; left unset if it's missing). It's written root-only to the PR's state volume
   `/opt/services/data/app-assets/qa/pr-<n>/site-billing/sites.json`, and `SITE_BILLING_CATALOG_PATH`
   points at it inside the container (`/opt/services/data/app-assets/site-billing/sites.json`).
3. The PR env file sets `SITE_BILLING_READ_ONLY=true` (above).

In test mode, *Start subscription* needs `SITE_MAIL_API_KEY` in the preview's env. Without it, it refuses
at the plan step, so a preview never emails anyone.

**Restricted key permissions** (Stripe Dashboard → Developers → API keys → *Create restricted key*,
live mode). Set everything to **None** except:

| Resource | Permission | Why |
|----------|-----------|-----|
| Customers | **Read** | customer name/email (subscriptions are listed with the customer expanded; fallback customers are retrieved) |
| Subscriptions | **Read** | the directory, reconcile |
| Invoices | **Read** | read-only by design; lets subscription data that refers to invoices load |
| Prices | **Read** | the subscription items' prices (amount/interval) |
| Products | **Read** | the price's product |

Checkout Sessions: **None** (`/join` is off in read-only mode). Customer portal: **None** (Stripe's
portal permission only matters for creating sessions, which is a write; the button is off). Payouts:
**None** (the tax email is off). Webhook endpoints and everything else: **None**. Store the key as the
GitHub secret `SITE_BILLING_QA_STRIPE_READ_KEY`. The step only passes it (and `SITE_BILLING_CLIENTS_JSON`)
for PRs whose preview includes site-billing.

**Test mode**, otherwise: the QA deploy writes the test key (`WL_EVENTS_STRIPE_SECRET_KEY`, refused if it's
live) and a shared test price (lookup key `wl-qa-standard-hosting-monthly`) into the PR's env file.
Subscriptions and metadata made there are test-mode only. Stripe doesn't email test-mode invoices; open
them from the test Dashboard.

There's no webhook on previews; the page re-reads Stripe after each action and on *Reconcile now*.

## Which sites are hooked up

[`deploy/billing/sites.json`](../deploy/billing/sites.json) lists **every** client
app (hosts ready for Traefik blocks). Enforcement only runs when
`billingRequired: true` **and** Stripe ids are filled.

Every client site has `billingRequired: true`, except the exempt ones
(`joe-dobbelaar`, `wl-admin-portal`, `talk-about-dreams`) and riders
(`a-new-day-coaching-crm` follows `a-new-day-coaching`). A site whose client
hasn't signed up yet (no subscription) stays up and gets no emails: see
[No subscription](#no-subscription-never-paused).

## Shared product

All clients buy the same Stripe product, **Standard web hosting**
(`$20/month`, `product.monthlyRetainerUsd`). Changing that amount and redeploying
changes what **new** sign-ups pay. Bootstrap moves an existing subscription to the
new price only if the catalog names it (`stripeSubscriptionId`), and the deployed
catalog names none, so reprice existing clients in the Stripe Dashboard.

### A site with its own price

Set `monthlyRetainerUsd` on the site in both catalogs (`deploy/billing/sites.json`
and `packages/site-billing/data/sites.json`), as `room01890` has (`40`). On deploy,
bootstrap finds or creates that monthly Price on the same Stripe product and writes
its id to the site's `stripePriceId` in the live catalog; don't fill that in by hand.

- *Start subscription*, the join link and `/v1/subscribe` all use the site's price.
  If its `stripePriceId` is missing they refuse (503, or 400 for `/v1/subscribe`); they
  never fall back to the shared price. PR previews have no price for these sites.
- Changing the shared amount never touches these sites, and the other way round.
- Sites `billedWith` another site follow the paying site's price.

## Sign up a client

After the deploy that has the site (and its price) in the catalog, use one of these.

**Start subscription (simplest; no customer id or secret needed).** On
`billing.joed.dev/admin`, find the site's row, *Start subscription*, type the client's
email, *Preview*, check the amount, then confirm. It makes the Stripe customer and emails
the client a payment link; paying saves the card for the following months.

**Join link (opens Stripe Checkout).** It answers "Billing for this site isn't set up yet"
until the site has a Stripe customer:

1. Create the customer in the Stripe Dashboard (live mode) with the client's name and email. Copy its `cus_...` id.
2. Add `"<site id>": { "stripeCustomerId": "cus_..." }` to the `SITE_BILLING_CLIENTS_JSON` GitHub secret
   (optionally `"subscriptionStartsAt": "YYYY-MM-DD"` for no charge before then). Saving a secret replaces
   all of it and GitHub won't show the old value, so paste the full JSON with every existing client.
3. Redeploy: `gh workflow run publish-app-images.yml --ref main -f apps=site-billing`.
4. Read the link. The admin page doesn't show join links, so on the active host run:

   ```bash
   sudo docker exec site-billing node -e 'console.log(require("./lib/join").joinUrl("<site id>"))'
   ```

   It never expires. Open it yourself first: Checkout should show the right amount.

Either way the subscription carries the site's id, so the admin row turns to *linked* by itself.

Don't use the *Provision site billing* workflow for this: its PR puts the customer id in this public repo.

## Bootstrap a client (Beyond the Bell first)

Go-live is automated on deploy once a real Stripe key is in the env file:

1. Put a real `STRIPE_SECRET_KEY` in `/opt/services/data/app-env/site-billing.env`
   (replace the `sk_test_...` stub). Optional: `SITE_BILLING_CUSTOMER_EMAIL`.
2. Deploy `site-billing`. The publish job:
   - Runs [`scripts/billing/bootstrap-stripe.mjs`](../scripts/billing/bootstrap-stripe.mjs)
     to create/reuse the shared Product + Price, the site Customer + Subscription
     (send_invoice), and webhook `https://billing.joed.dev/v1/webhooks/stripe`
   - Writes shared `prod_` / `price_` plus per-site `cus_` / `sub_` into the live catalog
   - Generates `SITE_BILLING_API_KEY` and `STRIPE_WEBHOOK_SECRET` if they are still stubs
3. On `billing.joed.dev/admin`, *Start subscription* with the client's email (it emails them the first
   invoice, Cc you), or *Link subscription* if they already pay on an existing one.

Manual equivalent:

```bash
sudo node scripts/billing/bootstrap-stripe.mjs \
  --env-file /opt/services/data/app-env/site-billing.env \
  --write-catalog /opt/services/apps/site-billing/catalog/sites.json \
  --write-env
```

When another client is ready: set `billingRequired: true`, set
`SITE_BILLING_BOOTSTRAP_SITE=<id>`, redeploy (or re-run bootstrap `--site <id>`).
They attach to the same Price (or the site's own, if it has one).

## Ops API (Bearer `SITE_BILLING_API_KEY`)

| Method | Path | Purpose |
|--------|------|---------|
| GET | `/v1/status` | Per-site entitlement |
| POST | `/v1/portal-session` | Stripe Customer Portal URL |
| POST | `/v1/subscribe` | Create customer + subscription (metadata `wlSiteId` + `site_ids`) |
| POST | `/v1/reconcile` | Re-read subscriptions and their `site_ids`, pull live subscription statuses |
| POST | `/v1/enforce` | Recompute grace/blocks + rewrite Traefik file |
| POST | `/v1/notices` | Preview the late-payment emails that are due now (or at body `at`, an ISO time). Sends and records nothing |
| POST | `/v1/notices/approve` | Approve & send, or skip, a pending client email: `{ kind, site, action }` |
| POST | `/v1/webhooks/stripe` | Stripe webhooks (signature verified) |

## Enforcement policy

From catalog defaults (`graceDays: 7`, `hardStopAfterDays: 14`):

1. Payment fails (`invoice.payment_failed` on the subscription's invoice, or the
   subscription turns `past_due` / `unpaid` / `paused`) → `grace` (site stays up).
2. After grace → `soft_blocked` (Traefik serves `/paused` for that Host), but
   never before the client's warning email was sent + 7 days (see below).
3. After hard-stop window → `suspended` (`composeDesired: stopped`), but never
   before the paused email was sent + 7 days.
4. Host cron runs `enforce-compose.mjs` every 5 minutes to
   `docker compose stop|start`.
5. `invoice.paid` / subscription `active` → clear blocks and start compose.

### No subscription: never paused

A billable site is only paused for a late payment on a subscription it has.
These all leave it **active** with no emails:

- no subscription yet (the client hasn't used their join link, or has a Stripe
  customer but nothing else; reconcile skips it),
- a one-off invoice with no subscription failing (the webhook ignores it),
- a subscription whose first payment never went through (`incomplete`,
  `incomplete_expired`),
- a `canceled` subscription with no late payment in progress (the client
  cancelled, or one left over from before enforcement). Check the admin page
  for these; nothing chases them automatically. If Stripe cancels a subscription
  *during* a late-payment incident, the timers keep running.

## Late-payment emails (Joe approves each one)

[`lib/notices.js`](../packages/site-billing/lib/notices.js),
approval page [`lib/notices-admin.js`](../packages/site-billing/lib/notices-admin.js).
**No email reaches a client until Joe approves it.** After every reconcile (at
startup and hourly) site-billing works out which client emails are due and
**queues** them as `pending`, then emails Joe once per pending email:
"[Billing] Approve: <kind> email to <client> for <site>", with a link to
**`billing.joed.dev/admin/notices`**. That page (same SSO as `/admin`) shows each
pending email with its exact subject and body, rendered at view time, with
**Approve & send** and **Skip** (both confirm first), plus the recently sent,
skipped and dropped ones. The email is rendered again when it's sent, so its
dates are right then. `POST /v1/notices/approve` (Bearer; `{ kind, site,
action: "approve" | "skip" }`) does the same from the API.

Client mail comes from the `support` sender (falls back to `billing` while that
profile isn't set up), replies go to `joe@joed.dev`, and `joedobbelaar@gmail.com`
is cc'd. Every email has a permanent **update your card** link,
`billing.joed.dev/card/<site>/<token>`
([`lib/card-link.js`](../packages/site-billing/lib/card-link.js)): the token is
an HMAC of the site id (like join links), and each click opens a fresh Stripe
Customer Portal session (or a new sign-up, if the subscription has ended).

**Never paused unwarned.** The enforcer
([`pauseSchedule`](../packages/site-billing/lib/entitlement.js)) pauses a site
no earlier than **max(payment failed + 7 days, warning sent + 7 days)**, where
the warning is the "payment failed" email (or the reminder, if Joe skipped
that one). Until a warning has been sent, the site is not paused at all. It's
stopped no earlier than **max(payment failed + 14 days, pause, paused email sent
+ 7 days)**, and not at all until the paused email has been sent. The pause
date in an email is worked out the same way at the moment it's sent, so it's
never in the past and always what the enforcer does.

Timeline when Joe approves each email as it comes up (day 0 = payment failed):

| When | Client (after Joe approves) | Joe, directly |
|------|-----------------------------|---------------|
| Day 0 (next hourly check) | "Your hosting payment for X didn't go through": the pause date and the card link | "[Billing] Approve: payment failed email…" |
| 2 days before the pause (day 5) | "Reminder: X will be paused on <date>" | "[Billing] X will be paused on <date>", "[Billing] Approve: pause reminder…" |
| Pause (day 7, or warning + 7) | "X is paused": visitors see a paused page; it comes back by itself once paid | "[Billing] X paused", "[Billing] Approve: paused email…" |
| Stop (day 14, or paused email + 7) | (nothing new; the container is stopped) | |
| Payment clears | "Thanks, X is all set" (only if one of the above went out) | "[Billing] Approve: you're back email…" |

If Joe approves the first email on day 3, the pause moves to day 10, the
reminder to day 8. All client emails are plain and short, signed "Joe".

Rules:

- **Once each per incident.** Each email's state is kept in `state.json`
  (`sites[id].notices.items`: `pending`, `sending`, `sent`, `skipped`,
  `dropped`), with `warnedAt` / `pausedNoticeAt` for the enforcer. `sending` is
  written before the email goes out, so a restart never sends it twice (and a
  send cut off that way doesn't count as a warning, so it doesn't pause). A
  failed send goes back to pending. A new failure after a recovery is a new
  incident and starts over (the old one is kept as history).
- **Skip.** A skipped email isn't sent. If Joe skips the first email, the
  reminder comes up at its usual time (day 5) as the next chance to warn; if he
  skips that too, the site isn't paused for that incident.
- **Moot emails are dropped automatically**, not left for approval: anything
  pending when the payment clears, and a pending reminder once the site is
  paused. Approving one that just became moot drops it and says so.
- **Who.** Only sites with `billingRequired`, not `exempt`, not `billedWith`
  another site. Riders are named in their parent's email and share its
  warning (they're paused with it). Sites on one Stripe customer get one email
  between them. The client's address is the Stripe customer's email.
- **Off switches.** `SITE_BILLING_READ_ONLY=true` (PR previews; the page shows
  it and refuses Approve/Skip) and `BILLING_NOTICES_ENABLED=false` queue, send
  and record nothing. Since nobody is warned then, nobody is paused either. A
  site whose Stripe status couldn't be read in a reconcile waits for the next.
- **Preview.** `POST /v1/notices` (Bearer, optional `{ "at": ISO }`) lists what
  the check would queue, drop and send to Joe, and the pending emails as they'd
  read now.

## Secrets (glados)

`/opt/services/data/app-env/site-billing.env` — see
`deploy/compose/site-billing.env.example`.

Also install host agent (cron runs as **root** for Docker socket access):

```bash
sudo cp scripts/billing/enforce-compose.mjs /opt/services/bin/wl-billing-enforce-compose.mjs
sudo chmod +x /opt/services/bin/wl-billing-enforce-compose.mjs
sudo cp deploy/cron/wl-billing.cron /etc/cron.d/wl-billing
```

Public hostname is **`billing.joed.dev`** (already on the glados Cloudflare tunnel).

Soft-block writes `/opt/services/infra/traefik/dynamic/billing-blocks.yml` while sites
are past grace; the file is **deleted** when all sites are clear (Traefik rejects
empty middleware maps).

## Local tests

```bash
npm test -w @wl-universe/site-billing
```
