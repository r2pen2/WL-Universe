# WL-39: Bookings: design

See [requirements.md](requirements.md). Bookings live in **wl-events**: they reuse its holds, Stripe Connect
checkout, webhook and confirmation email. There's no new service.

## Data

`bookings-<siteKey>` (private): one doc per booking.

| Field | Notes |
|---|---|
| `offeringId`, `offeringName` | from `offerings-<siteKey>` (WL-40) |
| `start`, `end` | wall-clock `YYYY-MM-DDTHH:MM`, America/New_York, as events |
| `usesRoom` | copied from the offering at booking time |
| `status` | `held` → `confirmed` / `expired` / `cancelled` |
| `name`, `email`, `message` | the visitor |
| `amountTotal`, `sessionId`, `paymentIntentId`, `stripeAccount` | when paid |
| `holdExpiresAt`, `createdAt`, `confirmedAt`, `confirmationSentAt` | |

**Day locks:** `roomDays-<siteKey>/<YYYY-MM-DD>` holds `{ intervals: [{start, end, bookingId, usesRoom}] }`. A
booking transaction reads and writes that one day doc, so no two overlapping bookings can commit. This is the same
idea as WL-28's per-event counter. Events aren't copied into it; the transaction reads the day's events too.
`roomDays` is added to wl-cms's private-collection guard.

## Shared rules (web-legos `api/booking.js`, new; site and wl-events share it like `isOnSale`)

- `slotsForDay(settings, offering, date, busy[], {now})`: open start times on the 30-minute grid, inside operating
  hours (WL-40's `isWithinOperatingHours`), at least 2 hours from now, at most 60 days out, and not overlapping
  `busy`.
- `busyFrom(events, intervals, offering)`: events, plus intervals that use the room, plus all intervals (Heidi's time).
- `bookingPrice(offering, minutes)`: per booking, or per hour × hours, in cents.

## wl-events

| Route | What |
|---|---|
| `GET /v1/bookings/:site/slots?offering=&date=` | public: open start times |
| `POST /v1/bookings` | public, rate-limited: `{site, offeringId, start, minutes, name, email, message}` → `{confirmed}` or `{url}` (checkout) |
| `GET /v1/bookings/:site` | admin: upcoming bookings |
| `POST /v1/bookings/:site/:id/cancel` | admin: cancel, which frees the interval |

**Admin authentication:** these routes take the signed-in admin's wl-auth token and check the `events` permission
through wl-auth. This is a small new piece: check how wl-auth exposes token verification. If there's no
server-side check, stop and report rather than inventing one.

**Checkout:** generalise WL-28's `createCheckout` so the line item, metadata (`kind: booking`) and return URLs can
come from a booking. The webhook settles `kind: booking` sessions against `bookings-*`. Event checkout is
unchanged.

**Confirmation:** `lib/ics.js` builds a VEVENT (UID = booking id, DTSTART/DTEND with TZID America/New_York, a
VTIMEZONE block, SUMMARY = offering, LOCATION = the room's address from site settings or contacts, DESCRIPTION =
message). It's sent once to the visitor and once to Heidi's contact email, through site-mail with the attachment.

## site-mail

`/v1/send` accepts `attachments: [{filename, contentType, content (base64)}]`, passed to nodemailer: at most 2,
256 KB in total, and only `text/calendar` and `application/pdf` allowed. Unit tests.

## room01890

- `routes/Book.jsx` at `/book`, which "Book the room" points to: pick an offering (space rental selected by
  default), a date (the next 60 days), a time from `/slots`, a length (space rental), name, email and message, then
  submit. It shows the total and the policy when set. Free offerings land on a "Booked, check your email" page.
- `/book-online` redirects to `/book?offering=<consultation>`.
- The admin "Bookings" list on `/admin/storefront` (WL-40's page) gets cancel buttons.

## Integration tests (service-level)

In `tests/integration/wl-events.integration.test.mjs`, against the preview:
1. Write a free test offering and a test event through wl-cms.
2. `/slots` excludes the event's time.
3. Book a free slot, which is confirmed.
4. The same slot again gets 409.
5. Cancel through the admin route (the test uses an operator key; check what the preview exposes, and if there's
   no safe way, test cancel in unit tests only).
6. The slot is open again.
7. wl-cms refuses `bookings` and `roomDays`.

Clean up everything afterwards. No browser and no payments.

## Risks

- **Admin authentication in wl-events is new.** Use wl-auth's existing verification; don't create a parallel one.
- **Time zones and DST:** every comparison uses America/New_York wall-clock helpers from WL-28/WL-40, with tests
  across the DST change.
- **Abuse:** free bookings could be spammed. Mitigations: a rate limit per IP, at most 2 open bookings per email,
  and Heidi can cancel.
