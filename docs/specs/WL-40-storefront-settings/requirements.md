# WL-40: Storefront settings: requirements

Plane: [WL-40](https://plane.joed.dev/main/browse/WL-40/) in epic [WL-24](https://plane.joed.dev/main/browse/WL-24/).
Comes before WL-38 (lessons) and WL-39 (bookable availability), which read these settings.

## Goal

Heidi has one admin page where she sets everything that applies to her whole storefront: when the room is open,
her cancellation and refund policy, what can be booked (consultations, space rental), and default capacities.
Nothing is hard-coded, because she hasn't decided most of it yet (Heidi, 4 Dec 2026: "I hadn't thought that far
ahead"; everything else is "configurable").

## Requirements

### R1. The page

- **R1.1** THE SYSTEM SHALL provide an admin-only page at `/admin/storefront` on room01890, reachable from the
  site's admin controls. Visitors who aren't signed in as an admin SHALL see the home page instead.
- **R1.2** Everything on the page SHALL be editable in place, with the same edit form the site already uses for
  events and content.

### R2. Operating hours

- **R2.1** Heidi SHALL be able to set opening hours for each weekday (e.g. `10:00-18:00`). An empty day means
  closed.
- **R2.2** Heidi SHALL be able to list closed dates (one per line, e.g. holidays).
- **R2.3** THE SYSTEM SHALL provide one shared rule, `isWithinOperatingHours(settings, start, end)`, in America/New_York,
  for WL-38 and WL-39 to use. Setting hours SHALL NOT change anything already scheduled.

### R3. Cancellation and refund policy

- **R3.1** Heidi SHALL be able to write one storefront-wide policy text.
- **R3.2** WHEN the policy is set, THE SYSTEM SHALL show it on event pages next to "Get a spot" and in the purchase
  confirmation email. WHEN it is empty, THE SYSTEM SHALL show nothing (no heading, no placeholder).

### R4. Offerings

- **R4.1** Heidi SHALL be able to add, edit and remove offerings: things people book by time, such as
  "Consultation" and "Space rental".
- **R4.2** Each offering SHALL have: name, description, price (optional; empty means free or "contact me"), price
  unit (`per booking` or `per hour`), default length in minutes, whether it uses the room, and whether it's
  currently offered.
- **R4.3** WL-40 stores and shows offerings on the settings page only. Booking them is WL-39.

### R5. Defaults

- **R5.1** Heidi SHALL be able to set a default lesson capacity (8) and the room's capacity at tables (8) and in
  rows (15). New events SHALL start with the default lesson capacity.

### R6. Data and access

- **R6.1** Settings and offerings SHALL be stored per site through wl-cms like other site content (room01890:
  `storefrontSettings-R01`, `offerings-R01`).
- **R6.2** Only admins SHALL be able to change them. Visitors may read only what pages need to show (the policy,
  active offerings).
- **R6.3** wl-events SHALL be able to read the settings (for the policy in emails now, and hours later).
