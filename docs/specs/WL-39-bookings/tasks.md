# WL-39: Bookings: tasks

Don't start until Joe has approved the spec and WL-40 (PR #140) is merged. Ticket ids in brackets are requirements.

- [ ] **1.** web-legos `api/booking.js`: `slotsForDay`, `busyFrom` and `bookingPrice`, with tests (grid, hours,
  closed dates, the 2-hour and 60-day limits, overlaps, DST). [R1.1, R1.2, A1, A5]
- [ ] **2.** site-mail attachments on `/v1/send`, with limits and tests. [R3.3]
- [ ] **3.** wl-events: the `bookings-*` and `roomDays-*` collections (via `cmsCollection`), the booking hold
  transaction, and the public `/slots` and `POST /v1/bookings` routes. Unit tests include racing bookings for one
  slot. [R1, R2.1, R2.3, R2.4]
- [ ] **4.** wl-events: generalise checkout for paid bookings, and handle `kind: booking` in the webhook.
  [R2.2]
- [ ] **5.** wl-events: `lib/ics.js` and a send-once confirmation to the visitor and to Heidi. [R3.1, R3.2]
- [ ] **6.** wl-events admin routes (list, cancel), authenticated through wl-auth's `events` permission. Add
  `bookings` and `roomDays` to wl-cms's private guard. [R4, R6.1]
- [ ] **7.** room01890: `/book`, the `/book-online` redirect, "Book the room" pointing to `/book`, and the admin
  bookings list with cancel. [R4.1, R4.2, R5]
- [ ] **8.** Service-level integration tests as in the design. [R6.2]
- [ ] **9.** READMEs and the PR. Don't merge; don't watch CI.
