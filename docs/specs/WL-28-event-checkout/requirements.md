# WL-28: Event checkout (Stripe Connect): requirements

Plane: [WL-28](https://plane.joed.dev/main/browse/WL-28/) in epic [WL-24](https://plane.joed.dev/main/browse/WL-24/).
Builds on WL-27 (events in wl-cms). Followed by WL-29 (roster and check-in), WL-30 (refunds) and WL-31 (go-live).

## Goal

A visitor can pay for a spot at a room01890 event on the site. The money goes straight to the site owner's own
Stripe account; Joe's platform never holds it and takes no fee. Every paid spot is recorded so WL-29 can show a
roster.

## Assumptions (Joe to confirm; Heidi hasn't answered yet)

- **A1.** One price per event, in whole or fractional US dollars. No member/non-member pricing yet.
- **A2.** A buyer can get 1 to 4 spots in one purchase. The roster records the buyer's name and email and the
  number of spots, not each guest's name.
- **A3.** A spot is held for 30 minutes while the buyer is at checkout (Stripe's minimum session lifetime).
- **A4.** Sales close when the event starts. Event times are read as America/New_York.
- **A5.** Joe's existing Stripe account is the Connect platform. It is the same account site-billing uses, with its
  own key and webhook secret for this service.
- **A6.** No sales tax is collected (MA admission tickets; see WL-24).

## Out of scope

The admin roster and check-in (WL-29), refunds and cancellation handling (WL-30), Heidi's live onboarding (WL-31),
discount codes, waitlists and multiple ticket types.

## Requirements

Written as "WHEN … THE SYSTEM SHALL …" (EARS). Each one has an id that tasks and tests refer to.

### R1. Event price

- **R1.1** THE SYSTEM SHALL let an admin set a numeric ticket price (USD) on an event, separate from the
  display-only `price` text.
- **R1.2** WHEN an event has no ticket price, THE SYSTEM SHALL behave exactly as in WL-27 (the `registerUrl` link,
  or no button).

### R2. Buying a spot

- **R2.1** WHEN an event is open, not started, has a ticket price, has spots left, and its site has a connected
  Stripe account, THE SYSTEM SHALL show a "Get a spot" control on the event page with a quantity of 1 to
  min(4, spots left).
- **R2.2** WHEN the visitor submits their name, email and quantity, THE SYSTEM SHALL create a Stripe Checkout
  Session **on the site's connected account** (a direct charge, no application fee) and send the visitor to it.
- **R2.3** THE SYSTEM SHALL take the amount, the event title and the capacity from the stored event record, never
  from the browser.
- **R2.4** WHEN payment succeeds, THE SYSTEM SHALL return the visitor to the event page with a "You're in"
  confirmation. WHEN the visitor cancels, it SHALL return them to the event page with nothing changed.
- **R2.5** IF the site has no connected account, or the event is not open, has started or has no ticket price,
  THEN THE SYSTEM SHALL refuse to create a session with a clear message and no charge.

### R3. Capacity

- **R3.1** THE SYSTEM SHALL count a spot as taken while it is paid **or** held by an unexpired checkout session.
- **R3.2** WHEN two buyers race for the last spots, THE SYSTEM SHALL hold spots atomically so that paid plus held
  spots never exceed capacity.
- **R3.3** WHEN a checkout session expires unpaid, THE SYSTEM SHALL release its hold.
- **R3.4** WHEN an event has no capacity set, THE SYSTEM SHALL not limit spots.
- **R3.5** THE SYSTEM SHALL show spots left on the event page when capacity is set.

### R4. Recording payments

- **R4.1** WHEN Stripe reports a completed, paid checkout session on a connected account, THE SYSTEM SHALL mark
  the registration paid, recording the buyer, quantity, amount and Stripe ids.
- **R4.2** THE SYSTEM SHALL verify every webhook's signature and SHALL process each Stripe event at most once
  (idempotent on the event id).
- **R4.3** WHEN a registration becomes paid, THE SYSTEM SHALL email the buyer a confirmation through site-mail,
  from the site's own sender.

### R5. Connecting a site's Stripe account

- **R5.1** THE SYSTEM SHALL let Joe (operator API key) create a Stripe-hosted onboarding link for a site. The site
  owner's account is Standard, with the full Stripe Dashboard, and the owner pays the Stripe fees.
- **R5.2** THE SYSTEM SHALL report whether a site's account can take charges.
- **R5.3** THE SYSTEM SHALL never store a site owner's secret keys; only the connected account id (`acct_…`).

### R6. Operations

- **R6.1** THE SYSTEM SHALL run as its own service (`wl-events`) and deploy through `publish-app-images.yml` like
  the other services.
- **R6.2** Stripe keys SHALL come from GitHub secrets, and the site → account mapping from a GitHub variable,
  merged into the service's env file on deploy.
- **R6.3** THE SYSTEM SHALL work end to end in Stripe test mode with a test connected account before WL-31.
