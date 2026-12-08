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

Stripe owns payment UX (Customer Portal) and is the record of which customer
pays for which site. This service reads that mapping and owns shutoff.

## Who pays for which site (Stripe metadata)

Each Stripe customer that pays for hosting carries metadata **`wl_site`**: a
comma-separated list of catalog site ids, e.g. `nicole-levin` or
`boston-mixtape,talk-about-dreams`. One key per customer, so it reads (and can
be edited by hand) in the Stripe Dashboard. Optional **`wl_starts_at`**
(`2027-10-01`) on the same customer means "no charge before this date": join
links and the admin's *Send invoice* turn it into a trial end.

- A customer's current subscription (live, not ending, on the shared price)
  covers every site in its `wl_site`, as before for a shared/family plan.
- Sites with `billedWith` are never tagged: they ride on their parent's
  customer and subscription (`a-new-day-coaching-crm` with `a-new-day-coaching`).
- A site tagged on two customers goes to the one with a live subscription,
  then the newest; the admin page flags the other one.

[`lib/stripe-directory.js`](../packages/site-billing/lib/stripe-directory.js)
caches the tags and subscriptions in memory and in
`<SITE_BILLING_STATE_DIR>/stripe-directory.json`, and
[`lib/catalog.js`](../packages/site-billing/lib/catalog.js) lays them over the
catalog, so join links, the portal, webhooks, reconcile and enforcement all
see Stripe's answer. It's refreshed at startup, on every reconcile (hourly and
`POST /v1/reconcile`), on `customer.*` and `customer.subscription.*` webhooks
(bootstrap adds the `customer.*` events to the existing webhook endpoint) and
after every admin action.

**Fallback.** A site no customer is tagged with still uses the
`stripeCustomerId` / `subscriptionStartsAt` that the deploy merges into the live
catalog from the `SITE_BILLING_CLIENTS_JSON` secret
([`merge-private-clients.mjs`](../scripts/billing/merge-private-clients.mjs)).
The admin's *Tag catalog customers in Stripe* button writes `wl_site` (and
`wl_starts_at`) onto those customers once; after that the tags win and the
secret is only a seed. Once every client is tagged (the button says "Nothing to
do") the secret can be emptied or deleted.

## Admin page: `billing.joed.dev/admin`

Behind the joed.dev SSO. One table of every site: label, hosts, billing email
(and whether it comes from a Stripe tag or the catalog fallback), subscription
status, entitlement/enforcement state, billedWith, enforced/exempt. Actions:

| Action | What it does |
|--------|--------------|
| Assign email | Finds the Stripe customer with that email (or creates one named after the site), adds the site to its `wl_site`, removes the site from any other customer's `wl_site`. Optional "no charge before" date → `wl_starts_at`. Doesn't cancel the old customer's subscription; it warns instead. |
| Send invoice | Starts a subscription on the shared price with `collection_method: send_invoice`, `days_until_due: 7`, `trial_end` from `subscriptionStartsAt` (as join links do), and has Stripe email the first invoice. Refuses billedWith sites, sites without a customer/email, and customers that already have a live subscription. |
| Copy join link | The site's permanent `/join/<site>/<token>` link. |
| Open portal | A Stripe Customer Portal session for the site's customer. |
| Reconcile now | `reconcileFromStripe()`: re-reads tags and subscription statuses. |
| Tag catalog customers in Stripe | The one-off backfill above. |

Anything that writes to Stripe shows what it will create or change and asks
before doing it (the API returns a plan unless the request has `confirm: true`).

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

**Trying it on a PR:** the preview `pr-<n>-site-billing.joed.dev/admin` is
behind the same SSO, and runs on Stripe **test mode**: the QA deploy writes
the test key (`WL_EVENTS_STRIPE_SECRET_KEY`, refused if it's live) and a shared
test price (lookup key `wl-qa-standard-hosting-monthly`) into the PR's env file
([`scripts/qa/site-billing-qa-env.mjs`](../scripts/qa/site-billing-qa-env.mjs)).
Customers, tags and invoices made there are test-mode only. Stripe doesn't email
test-mode invoices; open them from the test Dashboard. There's no webhook on
previews; the page re-reads Stripe after each action.

## Which sites are hooked up

[`deploy/billing/sites.json`](../deploy/billing/sites.json) lists **every** client
app (hosts ready for Traefik blocks). Enforcement only runs when
`billingRequired: true` **and** Stripe ids are filled.

Right now no site has `billingRequired: true`: nobody is paused until clients
get late-payment warning emails.

## Shared product

All clients buy the same Stripe product, **Standard web hosting**
(`$20/month`). Price lives on `catalog.product`, not per site. To reprice
everyone: change `product.monthlyRetainerUsd` and redeploy — bootstrap creates
the new Price and migrates every existing subscription.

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
3. Set the client's billing email on `billing.joed.dev/admin`, then either send
   them their join link or *Send invoice*.

Manual equivalent:

```bash
sudo node scripts/billing/bootstrap-stripe.mjs \
  --env-file /opt/services/data/app-env/site-billing.env \
  --write-catalog /opt/services/apps/site-billing/catalog/sites.json \
  --write-env
```

When another client is ready: set `billingRequired: true`, set
`SITE_BILLING_BOOTSTRAP_SITE=<id>`, redeploy (or re-run bootstrap `--site <id>`).
They attach to the same Price.

## Ops API (Bearer `SITE_BILLING_API_KEY`)

| Method | Path | Purpose |
|--------|------|---------|
| GET | `/v1/status` | Per-site entitlement |
| POST | `/v1/portal-session` | Stripe Customer Portal URL |
| POST | `/v1/subscribe` | Create customer (tagged `wl_site`) + subscription |
| POST | `/v1/reconcile` | Re-read `wl_site` tags, pull live subscription statuses |
| POST | `/v1/enforce` | Recompute grace/blocks + rewrite Traefik file |
| POST | `/v1/webhooks/stripe` | Stripe webhooks (signature verified) |

## Enforcement policy

From catalog defaults (`graceDays: 7`, `hardStopAfterDays: 14`):

1. Payment fails → `grace` (site stays up).
2. After grace → `soft_blocked` (Traefik serves `/paused` for that Host).
3. After hard-stop window → `suspended` (`composeDesired: stopped`).
4. Host cron runs `enforce-compose.mjs` every 5 minutes to
   `docker compose stop|start`.
5. `invoice.paid` / subscription `active` → clear blocks and start compose.

Unconfigured billable sites (no Stripe subscription id yet) stay **active** so
deploy does not brick production before retainers are wired.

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
