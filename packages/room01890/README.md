# room01890

Rebuild of room01890.com (a Wix site) as a WL site, served at **https://room01890.com** (www.room01890.com also serves). The old URL, room01890.joed.dev, is a permanent (301) redirect to room01890.com that keeps the path and query.

- Pages: `/` (Hero, Meeting Space, Events & Games, Our Space gallery and lightbox, Get in Touch form), `/events` and `/events/:id` (see [Events](#events)), `/book-online` (Consultation service card), and the admin-only `/admin/storefront` (see [Storefront settings](#storefront-settings)).
- Data: wl-cms site `room01890`, siteKey **`R01`**, in the shared `wladminportal` Firebase project. Text lives in `siteText-R01`, images in `siteImages-R01`, users in `users-R01`. Inquiry-form responses go through wl-forms (`formId: room01890-inquiry`), plus an email via site-mail (`SITE_ROOM01890_*`).
- Every piece of copy is a WL header or text element (`WLLayoutHeader` / `WLLayoutText`, wrapped in `client/src/components/Wl.jsx`), keyed by a text id in [`client/src/content.js`](client/src/content.js). That file also holds the exact source copy, which is used as the fallback until the CMS has the id. Every photo is a `WLImageV2`, keyed by an image id in the same file. Signed-in admins (joed.dev SSO) can click any text or photo to edit it. The email, phone and address are `WLEmailAddress` / `WLPhoneNumber` / `WLStreetAddress` (values in Site settings, fallbacks in `CONTACTS` in `content.js`).

## Events

Events (`/events`, `/events/:id`, and the next three under "Events & Games" on the home page) are wl-cms **models**: web-legos' `WLEvent` in collection `events`, stored as `events-R01` (room01890 is a v2-models site). There's no seeding: the list starts empty and the home-page strip stays hidden until there's an upcoming event.

- **Fields:** `title`, `startsAt` / `endsAt` (datetime-local wall-clock time, e.g. `2027-01-15T19:00`), `location`, `price` (display text, "$20 entry"), `capacity`, `status` (`open` | `closed` | `cancelled` | `draft`; drafts are visible to admins only), `registerUrl`, `description`, `image`.
- **Editing:** signed-in admins with the `events` permission (operators and joed.dev SSO admins have it) get **New event** and **Edit event** buttons, which open web-legos' `ModelEditModal`. Shift+Enter adds a paragraph break in the description.
- **Register:** an open event with a `registerUrl` shows a **Register** button that links to it (e.g. a Stripe Payment Link). Checkout on the client's own Stripe account is WL-28.
- **Helpers** (upcoming vs. past, date formatting): `packages/web-legos/api/events.js`.
- New page copy ids (`events-upcoming-header`, `events-page-header`, `events-page-text`, `events-empty-text`) use their `content.js` fallbacks until they're in the CMS; rerun the seed script to add them.

## Storefront settings

`/admin/storefront` (WL-40) is Heidi's page for everything that applies to the whole storefront. It's for admins
with the `events` permission only; anyone else is sent to the home page (the page waits until the sign-in and
permissions have loaded). Admins reach it from the **Storefront settings** button next to **New event** on `/events`.

- **Opening hours & policy, Defaults:** one web-legos `WLStorefrontSettings` record (a `StaticSiteModel`, so it
  can't be deleted or duplicated), stored as `storefrontSettings-R01/storefront`. Fields: `hoursMon` … `hoursSun`
  (`HH:MM-HH:MM` in New York time, empty = closed), `closedDates` (one `YYYY-MM-DD` per line),
  `cancellationPolicy`, `defaultLessonCapacity` (8), `roomCapacityTables` (8), `roomCapacityRows` (15). Until
  Heidi saves it there's no record and the defaults apply.
- **Offerings:** web-legos `WLOffering` records in `offerings-R01`: `name`, `description`, `price` (optional,
  USD), `priceUnit` (`per booking` / `per hour`), `defaultMinutes`, `usesRoom`, `active`, `order`. Inactive ones
  are dimmed. WL-40 only stores and lists them; booking them is WL-39.
- **Editing:** the same `ModelEditModal` as events, opened with web-legos' `ModelEditButton` / `AddModelButton`.
- **Where they show:** the policy appears under **Get a spot** on event pages and in the wl-events confirmation
  email, and nowhere when it's empty. **New event** starts with the default lesson capacity.
- **Rules** (`parseHours`, `isWithinOperatingHours`, `policyText`): `packages/web-legos/api/storefront.js`,
  shared with wl-events. Setting hours doesn't change anything already scheduled.
- Page copy ids `storefront-*` use their `content.js` fallbacks until they're in the CMS.

## Scripts

```bash
# Re-download the source photos, logo and SVG glyphs from room01890.com
node packages/room01890/scripts/fetch-source-assets.mjs

# Seed wl-cms with the source copy + photos (skips ids that already exist; --overwrite to replace)
WL_CMS_URL=https://wl-cms.joed.dev WL_CMS_API_KEY=... node packages/room01890/scripts/seed-cms.mjs
```

`source-assets/` holds what was downloaded:

- `images/`: photos at no more than 1920px, the files that get uploaded to the CMS
- `icons/`: every inline SVG glyph on the source pages

The bundled copies used by the client are in `client/src/assets/`.

## Local dev

```powershell
npm run client -- room01890   # port 3113; needs the local stack (npm run stack) with a wladminportal service account
```

## Deploy

The site deploys like the other SPA sites, through `publish-app-images.yml` (`deploy/compose/room01890.yml`, with a Traefik rule for `room01890.com` and `www.room01890.com`, plus a 301 redirect from `room01890.joed.dev`).

On its first prod deploy, `scripts/glados/provision-site.sh` sets up the site on glados:

- creates `/opt/services/data/app-env/room01890.env`
- copies the wladminportal service account
- generates the wl-auth and wl-forms keys

After that first deploy, run the seed script once.

Admin sign-in (Google) also needs `room01890.com` and `www.room01890.com` listed under *Authorized domains* in the wladminportal Firebase Auth settings.
