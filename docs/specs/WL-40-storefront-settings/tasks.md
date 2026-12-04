# WL-40: Storefront settings: tasks

Don't start until Joe has approved the spec. The ids in brackets are the requirements a task satisfies.

- [x] **1.** `WLStorefrontSettings` (StaticSiteModel) and `WLOffering` in web-legos `models.ts`, with labels, types,
  options and decimals, plus `fromFirestore` tests. [R2.1, R2.2, R3.1, R4.2, R5.1, R6.1]
- [x] **2.** `api/storefront.js`: `parseHours`, `isWithinOperatingHours` (America/New_York; tests for closed days,
  closed dates, the edges and DST), and `policyText`. [R2.3, R3.2]
- [x] **3.** room01890 `/admin/storefront` page using the existing `ModelEditModal`, `AddModelButton` and
  `ModelEditButton`, with an admin-only link from `/events`, and a redirect for people who aren't admins.
  [R1.1, R1.2, R4.1, R4.3]
- [x] **4.** Show the policy in `TicketBox` only when it's set. New events take the default lesson capacity.
  [R3.2, R5.1]
- [x] **5.** wl-events `lib/settings.js`; the confirmation email adds the policy only when it's set; unit tests.
  [R3.2, R6.3]
- [x] **6.** Service-level integration tests: settings and an offering written through wl-cms on the preview are
  read back by wl-events / wl-cms. [R6.1, R6.3]
- [ ] **7.** README notes for room01890 and web-legos. Green on the QA preview; don't merge.
  (READMEs done, plus wl-events. The QA preview and integration run are pending on the PR.)
