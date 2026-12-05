# WL-39: Bookable availability (consultations and space rental): requirements

Plane: [WL-39](https://plane.joed.dev/main/browse/WL-39/) in epic [WL-24](https://plane.joed.dev/main/browse/WL-24/).
Builds on WL-40 (storefront settings: operating hours, policy, offerings), which must merge first, and on WL-28
(wl-events: holds, Stripe Connect checkout, confirmation email).

## Goal

Heidi publishes when she's available. Visitors pick an offering ("Consultation", "Space rental"), choose an open
time and book it, paying if the offering has a price. There is one small room, so nothing that uses the room can
overlap: not a lesson, not a rental, not an in-person consultation.

## Assumptions (Joe to confirm)

- **A1.** Bookings start on a 30-minute grid (10:00, 10:30, …). Length: the offering's default; for space rental
  the visitor picks any length in 30-minute steps, limited only by operating hours (Heidi: no other minimum or
  maximum).
- **A2.** A booking is confirmed straight away when the offering is free, and when paid on checkout when it has a
  price. Heidi doesn't approve bookings by hand.
- **A3.** Availability is "operating hours minus everything that uses the room". Heidi doesn't enter separate
  availability windows; if she wants a day off, she adds a closed date (WL-40). This replaces the "availability
  window" idea in the WL-39 ticket, because her answers put everything inside operating hours.
- **A4.** Offerings that don't use the room (e.g. a remote consultation) still can't overlap each other, because
  Heidi is one person.
- **A5.** Bookable up to 60 days ahead, and not less than 2 hours ahead.

## Requirements

### R1. Seeing open times

- **R1.1** THE SYSTEM SHALL list open start times for an offering on a given date, computed by wl-events from the
  operating hours, closed dates, scheduled events (WL-27/28), and existing bookings and holds.
- **R1.2** An event, or a booking that uses the room, SHALL block the room. Any booking SHALL block Heidi's time (A4).
- **R1.3** Only active offerings (WL-40) SHALL be bookable.

### R2. Booking

- **R2.1** WHEN a visitor submits an offering, start, length (space rental), name, email and an optional message,
  THE SYSTEM SHALL hold that time in a transaction, so that two visitors can never get overlapping bookings.
- **R2.2** WHEN the offering is free, THE SYSTEM SHALL confirm the booking straight away. WHEN it has a price, it
  SHALL create a Stripe Checkout Session on the site's connected account (per booking, or per hour × hours, as WL-28
  does for events) and confirm on payment. Holds expire like WL-28's (about 31 minutes).
- **R2.3** THE SYSTEM SHALL take the price, length rules and hours from stored settings and offerings, never from
  the browser.
- **R2.4** IF the time is no longer open, THEN THE SYSTEM SHALL refuse with 409 and the visitor picks again.

### R3. Confirmation and calendar invite

- **R3.1** WHEN a booking is confirmed, THE SYSTEM SHALL email the visitor and Heidi, each with a calendar invite
  (.ics, America/New_York) attached, sent once.
- **R3.2** The visitor's email SHALL include the cancellation policy only when it's set (WL-40).
- **R3.3** site-mail SHALL support attachments on `/v1/send` (it doesn't today).

### R4. Heidi's view

- **R4.1** Admins SHALL see upcoming bookings (offering, time, name, email, message, paid or not) on the storefront
  settings page, or on a "Bookings" page linked from it.
- **R4.2** Admins SHALL be able to cancel a booking, which frees the time. Refunds stay with WL-30; Heidi refunds in
  Stripe herself.

### R5. Site

- **R5.1** The "Book the room" button (WL-44) SHALL open booking for space rental. A "Book a consultation" entry
  SHALL be offered where the old /book-online page was.
- **R5.2** Booking is a short form: offering, date, an open start time, length (space rental), name, email,
  message. It shows the price total and the policy when set.

### R6. Privacy and tests

- **R6.1** Bookings (names, emails, messages) SHALL be private: stored in `bookings-<siteKey>`, refused by wl-cms's
  private-collection guard (WL-28), and readable only through wl-events' admin routes.
- **R6.2** Integration tests SHALL be service-level only: open times reflect a test event written through wl-cms; a
  free booking blocks its slot (a second attempt gets 409); cancel frees it; `bookings` is refused by wl-cms. No
  browser and no payments.
