/**
 * Storefront settings and offerings (WL-40): wl-cms models WLStorefrontSettings (one record,
 * storefrontSettings-R01) and WLOffering (offerings-R01). Edited on /admin/storefront; the policy
 * shows on event pages and new events take the default lesson capacity.
 */
import { useEffect, useState } from "react";
import { WLOffering, WLStorefrontSettings, sortByOrder } from "../../libraries/Web-Legos/api/models.ts";
import { CmsManager } from "../../libraries/Web-Legos/api/cms.ts";

/** One request per collection per page load, shared by every component that asks. */
const requests = new Map();
function loadCollection(collection) {
  if (!requests.has(collection)) {
    requests.set(
      collection,
      CmsManager.getShared()
        .fetch(`/site-models?collection=${collection}`)
        .then((res) => (res.ok ? res.json() : Promise.reject(new Error(`HTTP ${res.status}`))))
        .then((data) => (Array.isArray(data) ? data : []))
        .catch((err) => {
          console.warn(`room01890: couldn't load ${collection}`, err);
          requests.delete(collection);
          return null;
        }),
    );
  }
  return requests.get(collection);
}

/** The stored settings record (the one saved as WLStorefrontSettings.DOCUMENT_ID, else the first), or undefined. */
export function pickSettingsRecord(records) {
  return (records || []).find((r) => r.id === WLStorefrontSettings.DOCUMENT_ID) || (records || [])[0];
}

/**
 * { record, settings, loaded }: `record` is the stored data (undefined until there is one), `settings`
 * its plain fields with the model's defaults filled in (defaultLessonCapacity 8, …).
 */
export function useStorefrontSettings() {
  const [state, setState] = useState({ record: undefined, loaded: false });
  useEffect(() => {
    let cancelled = false;
    loadCollection(new WLStorefrontSettings().collection).then((records) => {
      if (!cancelled) setState({ record: pickSettingsRecord(records), loaded: true });
    });
    return () => {
      cancelled = true;
    };
  }, []);
  const model = new WLStorefrontSettings().fromFirestore(state.record);
  return { record: state.record, settings: { ...model.toFirestore(), id: model.id }, loaded: state.loaded };
}

/** { offerings, loaded }: every offering, in `order`. Pages for visitors filter to `active`. */
export function useOfferings() {
  const [state, setState] = useState({ offerings: [], loaded: false });
  useEffect(() => {
    let cancelled = false;
    loadCollection(new WLOffering().collection).then((records) => {
      if (!cancelled) setState({ offerings: sortByOrder([...(records || [])]), loaded: true });
    });
    return () => {
      cancelled = true;
    };
  }, []);
  return state;
}
