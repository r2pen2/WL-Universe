# WL-40: Storefront settings: design

See [requirements.md](requirements.md). It's built entirely from existing pieces: two models, one page and one
helper. There's no new service or endpoint.

## Models (web-legos `api/models.ts`)

**`WLStorefrontSettings extends StaticSiteModel`** stores a single record in collection `storefrontSettings`
(v2 sites: `storefrontSettings-R01`). `StaticSiteModel` already means "can't be deleted, no second one, editable",
and `ModelEditModal` already handles it. It's used today by boston-mixtape's `FeaturedVideo`.

| Group | Field | Notes |
|---|---|---|
| shortStrings | `hoursMon` … `hoursSun` | `HH:MM-HH:MM`, empty = closed; `shortStringTypes` hint for validation |
| longStrings | `closedDates` | one `YYYY-MM-DD` per line |
| longStrings | `cancellationPolicy` | empty = not shown anywhere |
| numbers | `defaultLessonCapacity` (8), `roomCapacityTables` (8), `roomCapacityRows` (15) | |

Hours are seven flat fields because `ModelEditModal` only edits flat fields. That reuses the form unchanged.

**`WLOffering extends SiteModel`** is a list in collection `offerings` (`offerings-R01`), edited like events:

| Group | Field | Notes |
|---|---|---|
| shortStrings | `name`, `priceUnit` (`per booking` / `per hour`, via `shortStringOptions`) | |
| longStrings | `description` | |
| numbers | `price` (optional, decimals), `defaultMinutes`, `order` | `numberDecimals.price` (WL-28 added decimals) |
| booleans | `usesRoom`, `active` | |

## Shared rules (web-legos `api/storefront.js`, new)

- `parseHours("10:00-18:00")`: `{open, close}` in minutes, or null.
- `isWithinOperatingHours(settings, start, end)`: America/New_York, using WL-28's `parseEventTimeInZone`. It
  returns false on closed dates or days, or outside the hours.
- `policyText(settings)`: the trimmed policy, or `""`.

These are unit-tested like `api/events.js`. The site and wl-events both import them, the same way `isOnSale` is
shared.

## room01890

- **Route `/admin/storefront` → `routes/StorefrontSettings.jsx`.** It redirects to `/` unless
  `useEditPermissions().events` (an existing permission, so no new wl-auth setup).
  - **Section "Opening hours & policy":** a read-only summary of the settings, plus `ModelEditButton` (existing,
    styled with `buttonComponent`) that opens `ModelEditModal` on `WLStorefrontSettings`.
  - **Section "Offerings":** the list, with `AddModelButton` / `ModelEditButton` (existing). Inactive offerings
    are shown dimmed.
  - **Section "Defaults":** part of the settings record's edit form.
- **Admin link:** a "Storefront settings" link, shown only to admins, next to "New event" on `/events`.
- **Policy on event pages:** `TicketBox` shows `policyText(settings)` under the button when it's not empty.
- **Defaults:** `useEventEditor().openNew` pre-fills capacity from `defaultLessonCapacity`.

## wl-events

`lib/settings.js`: `readSettings(db, site)` reads `storefrontSettings-<siteKey>` through `cmsCollection()`. The
confirmation email adds the policy paragraph only when it's set. Nothing else in wl-events changes now; WL-39 uses
the hours.

## Privacy and access

The settings and offerings are public content (the policy and offering names are meant to be seen), so the normal
`/site-models` read is fine and wl-cms's private-collection guard doesn't apply. Writes already require an admin
through the existing edit flow.

## Reuse at a glance

- **New:** two model classes, `api/storefront.js`, one page, `lib/settings.js` in wl-events.
- **Reused unchanged:** `StaticSiteModel`, `ModelEditModal`, `AddModelButton`, `ModelEditButton` (the WL-27 change
  map flagged these as unused), `/site-models`, `cmsCollection`, `parseEventTimeInZone`, `useEditPermissions`.

## Integration tests (service-level only)

Extend `tests/integration/` with: the settings record written through wl-cms on the preview is read by wl-events
(`/health` or a small public `GET /v1/settings/:site` that returns the policy only); and an offering written through
wl-cms is listed back. No browser.
