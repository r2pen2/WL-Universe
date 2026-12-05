# Web-Legos
A library of web assets build with [NextUI](https://nextui.org/) and [MaterialUi](https://mui.com/) that I include as a git submodule in my React projects.

Created by Joe Dobbelaar

## Storefront settings (WL-40)

- `WLStorefrontSettings` (`api/models.ts`): a `StaticSiteModel` in collection `storefrontSettings`: weekday
  hours `hoursMon` … `hoursSun`, `closedDates`, `cancellationPolicy`, `defaultLessonCapacity`,
  `roomCapacityTables`, `roomCapacityRows`. A new record is saved as `WLStorefrontSettings.DOCUMENT_ID`
  (`storefront`) so there's only ever one.
- `WLOffering` (`api/models.ts`): bookable things in collection `offerings` (`name`, `description`, `price`
  with decimals, `priceUnit`, `defaultMinutes`, `usesRoom`, `active`, `order`).
- `api/storefront.js`: `parseHours("10:00-18:00")`, `closedDates(settings)`,
  `isWithinOperatingHours(settings, start, end)` (America/New_York, via `parseEventTimeInZone` in
  `api/events.js`) and `policyText(settings)`. wl-events loads this file with plain Node, so its only import is
  `./events.js`.
