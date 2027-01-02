# room01890 go-live: from Stripe test mode to real sales (WL-31)

Turns on real ticket and booking payments on room01890.com, paid into the site owner's (Heidi's) own Stripe
account. Service: [wl-events](../../packages/wl-events/README.md). Stripe facts were checked against
docs.stripe.com on 2027-01-01.

**Who:** **Joe** = needs Joe's Stripe, GitHub or card. **Heidi** = only Heidi can do it. **Agent** = an agent can run it
with Joe's go-ahead.

## The idea

Sales are on only while `WL_EVENTS_ACCOUNTS_JSON` names an account. So: empty it first, change everything else
while sales are closed, and name Heidi's live account last. Whatever gets deployed in between, and in whatever
order, nobody can pay into a half-switched setup.

While sales are closed, priced events show their plain register link (or no button) and paid bookings are refused
with a message. Free bookings keep working. Nothing real is lost: in test mode only Stripe's test cards work.

The commands below use the host where the stack is active (`ssh` to it first) and this shorthand:

```bash
connect() { sudo docker exec wl-events node scripts/connect.mjs room01890 "$@"; }
```

"Redeploy" always means this, then checking that the run finished green:

```bash
gh workflow run publish-app-images.yml --repo r2pen2/WL-Universe --ref main -f apps=wl-events
```

Another merge to main cancels a run in progress. Hold merges during steps 3 and 6, or redeploy again.

## 1. Before you start

- [ ] **Agent:** PR #160 (roster and refunds) and this runbook's PR are merged and deployed. Without #160,
      `charge.refunded` is ignored and there is no refund button.
- [ ] **Joe and agent: rehearse in test mode, on production, while it still has the test values.** A full purchase has
      never been confirmed there, and the test account was last seen refusing charges. This is the place to find
      bugs: Stripe's agreement doesn't allow live-mode testing with a real card.
      1. Add `charge.refunded` to the test-mode webhook endpoint in Stripe.
      2. `connect check --test`. If the test account isn't finished, `connect link --test` and fill it in with Stripe's
         [test data](https://docs.stripe.com/connect/testing).
      3. Buy a spot with card `4242 4242 4242 4242`, then refund it from the roster. Use the tables in step 7.
- [ ] **Joe: give QA previews their own test values.** They share production's until these are set, and they refuse a
      live key, so every room01890 and wl-events preview would fail. In Stripe **test mode**, copy the secret key:
      ```bash
      gh secret set WL_EVENTS_QA_STRIPE_SECRET_KEY --repo r2pen2/WL-Universe     # paste at the prompt
      ```
      **Agent:** copy today's account map, which isn't secret:
      ```bash
      gh variable set WL_EVENTS_QA_ACCOUNTS_JSON --repo r2pen2/WL-Universe \
        --body "$(gh variable get WL_EVENTS_ACCOUNTS_JSON --repo r2pen2/WL-Universe)"
      ```
- [ ] **Joe or Heidi: clear out test payments.** See [Test registrations and bookings](#test-registrations-and-bookings).
- [ ] **Joe or Heidi: close what has a price**, so they don't go on sale before the first purchase in step 7 has worked: set
      priced events to **Closed** and turn priced offerings off. Write down which ones.

## 2. Joe: prepare Stripe, in live mode

All in Joe's platform account, with the Dashboard out of test mode.

- [ ] **Connect is on for live mode.** Open [Connect](https://dashboard.stripe.com/connect) and finish whatever it asks
      for, including the [platform profile](https://dashboard.stripe.com/connect/profile). In
      [Connect settings](https://dashboard.stripe.com/account/applications/settings) fill in the name, colour and icon:
      Stripe-hosted onboarding requires them.
- [ ] **Statement descriptor.** Turn on **Collect public details** and include the statement descriptor in
      [Public details](https://dashboard.stripe.com/settings/connect/onboarding-options/public-details), so Heidi is
      asked for it.
- [ ] **Create a secret key** for wl-events (not site-billing's). Stripe shows a live key only once.
- [ ] **Create the webhook endpoint** in [Workbench > Webhooks](https://dashboard.stripe.com/workbench/webhooks):
  - Events from: **Connected accounts** (not "Your account"; the CLI can't check this)
  - URL: `https://wl-events.joed.dev/v1/webhooks/stripe`
  - Events: `checkout.session.completed`, `checkout.session.expired`, `checkout.session.async_payment_succeeded`,
    `checkout.session.async_payment_failed`, `charge.refunded`
  - Keep its signing secret (`whsec_...`) for step 3.

## 3. Close sales and load the live keys

- [ ] **Joe, or an agent with Joe's OK:** close sales **first**.
      ```bash
      gh variable set WL_EVENTS_ACCOUNTS_JSON --repo r2pen2/WL-Universe --body '{}'
      ```
- [ ] **Joe:** set both secrets. Paste at the prompt, so they don't land in shell history.
      ```bash
      gh secret set WL_EVENTS_STRIPE_SECRET_KEY --repo r2pen2/WL-Universe
      gh secret set WL_EVENTS_STRIPE_WEBHOOK_SECRET --repo r2pen2/WL-Universe
      ```
- [ ] **Agent:** redeploy, then check:
  - `connect status` says **LIVE** and "none, so sales are off".
  - `curl -s https://wl-events.joed.dev/health` has `configured: true`, `webhookSecret: true`, `connected: false`.

## 4. Heidi: connect the Stripe account

The link works **once**, expires after **a few minutes**, and opens Heidi's personal details. Stripe says not to email
or text it, and message apps that preview links use it up. So do this **together, in person**, on Heidi's device. Never run
`link` in a GitHub workflow: this repo's logs are public.

Heidi should have ready: legal name and address, date of birth, SSN or EIN, business type, website
(room01890.com), bank account details, and the name buyers should see on their card statement (5 to 22 characters).

- [ ] **Joe:** with Heidi there, run `connect link --create-account`. It prints the link and the new account id. Write
      the `acct_...` id in WL-31 (not the link).
- [ ] **Heidi:** opens the link and fills everything in. Joe doesn't need to see any of it.
- [ ] If the link expired or was interrupted: `connect link --account acct_...` for a new one. Don't use
      `--create-account` again; it refuses anyway.

## 5. Check before turning sales on

- [ ] **Agent:** `connect check --account acct_...`. Repeat until there is no `FAIL`. Stripe's verification can take a
      while, and that's fine: sales are closed.
- [ ] **Joe:** go through the `look` lines. Confirm in the Dashboard that the webhook endpoint says **Connected
      accounts**.

## 6. Turn sales on

- [ ] **Joe, or an agent with Joe's OK:** set the variable to exactly what `check` printed. Nothing else changes in this
      step.
      ```bash
      gh variable set WL_EVENTS_ACCOUNTS_JSON --repo r2pen2/WL-Universe --body '{"room01890":"acct_..."}'
      ```
- [ ] **Agent:** redeploy, then `connect check` must say **READY**, and `/health` must say `connected: true`.

## 7. One real purchase and refund

Stripe's agreement [prohibits testing in live mode with real card details](https://docs.stripe.com/testing), so make
this a genuine sale: a real, cheap spot that someone really buys, then a normal refund. The debugging belongs in
the test-mode rehearsal (step 1).

- [ ] **Heidi or Joe:** open one real event with a low ticket price (Stripe's minimum is $0.50) and a small capacity.
      Keep the others closed. If there's no such event, decide with Heidi what to offer.
- [ ] **Joe:** buy one spot on room01890.com with Joe's own card. Not Heidi's: owners shouldn't charge their own cards.

Check the purchase:

| Where | What to see | If not |
|---|---|---|
| The site | "You're in" after paying | `sudo docker logs wl-events --since 15m` |
| Joe's email | the confirmation from the site's sender | look for an email error in the same logs |
| Event roster (`/admin/events/<id>/roster`) | the registration is **Paid**, and one spot fewer is left | the webhook didn't get through: next row |
| Joe's Stripe, the webhook's deliveries | `checkout.session.completed` answered **200** | 400 = wrong signing secret: fix it, redeploy, then **Resend** the event |
| Heidi's Stripe, Payments | the ticket price, in live mode, no application fee | stop and roll back |

- [ ] **Joe or Heidi:** on the roster, press **Refund** for that registration.

Check the refund:

| Where | What to see |
|---|---|
| Event roster | **Refunded**, and the spot is free again |
| Joe's Stripe, the webhook's deliveries | `charge.refunded` answered **200** |
| Heidi's Stripe, the payment | refunded |
| Joe's card statement | the charge under the right name, then the refund (about 5 to 10 business days; a quick refund can make the charge vanish instead) |

Two things that look wrong but aren't: Stripe **keeps its processing fee** on a refund, so Heidi is out a few
dozen cents. And refunds come out of the *available* balance, so on a brand-new account the refund can stay
**pending** in Stripe until money has settled there, while the roster already says Refunded.

## 8. Open for business

- [ ] **Joe or Heidi:** reopen the events and offerings closed in step 1.
- [ ] **Joe:** in Stripe **test mode**, disable the old endpoint for `https://wl-events.joed.dev/v1/webhooks/stripe`. Its
      deliveries now fail the signature check. Leave the `pr-<n>-wl-events` ones; previews use them.
- [ ] **Agent:** run `connect check` once more and close WL-31.

## Rolling back

Before the first real purchase: set `WL_EVENTS_ACCOUNTS_JSON` to `{}` and redeploy. Sales are closed; nothing else
needs undoing.

After any real purchase:

1. **Close the priced events and turn priced offerings off** on the site. This stops new checkouts at once, without a
   deploy.
2. **Wait 31 minutes.** Checkouts already open can still be paid until they expire.
3. Only if the service itself must be cut off: set the variable to `{}` and redeploy.

- **Don't put the test key back in production.** It can't refund real payments. With the live key and `{}`, roster refunds
  still work, because each registration remembers its account.
- **Payments or refunds that arrive while the variable is `{}` are answered 200 but not recorded.** Stripe won't retry
  them. Once the account is mapped again, **Resend** those events from the Stripe Dashboard (possible for 15 days).
- **If the key leaked:** rotate it in Stripe, set the secret again, redeploy.

## Test registrations and bookings

Payments made with test cards are ordinary records on the site. They don't go away with the switch:

- **Paid test registrations and confirmed test bookings still take up real spots and times**, and show in the roster.
- **They can't be refunded after the switch.** The live key can't see test payments, so Refund (and "Refund everyone")
  fails for them.
- **Unfinished test checkouts** free their spots by themselves after 31 minutes. Their Stripe events no longer pass the
  signature check, so they change nothing.

Before the switch, on each event's roster press **Cancel without refund** (no money moved), and cancel test
bookings in the site's storefront admin. This also works after the switch. `connect check` counts what's left under
"Test payments" and names the events and booking ids.
