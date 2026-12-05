// Storefront settings (WL-40): the one record admins edit on the site's /admin/storefront, stored by
// wl-cms as storefrontSettings-<siteKey>. wl-events reads it for the cancellation policy in the
// confirmation email now, and the opening hours later (WL-38 / WL-39). The rules live in web-legos
// (api/storefront.js) so the site and this service agree; see collections.js for the path.
const shared = require("../../web-legos/api/storefront.js");
const { settingsCollection } = require("./collections");

/** The id the site saves the record under (WLStorefrontSettings.DOCUMENT_ID in web-legos models.ts). */
const SETTINGS_DOCUMENT_ID = "storefront";

/** The stored settings (with their id), or null when the site has none yet. */
async function readSettings(db, site) {
  const collection = db.collection(settingsCollection(site));
  const doc = await collection.doc(SETTINGS_DOCUMENT_ID).get();
  if (doc.exists) return { ...doc.data(), id: doc.id };
  // A record created some other way (e.g. by hand in the console): the first one.
  const snap = await collection.get();
  const first = snap.docs[0];
  return first ? { ...first.data(), id: first.id } : null;
}

module.exports = {
  SETTINGS_DOCUMENT_ID,
  readSettings,
  policyText: shared.policyText,
  isWithinOperatingHours: shared.isWithinOperatingHours,
};
