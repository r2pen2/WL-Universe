/**
 * Firestore for integration tests (WL-33), through firebase-admin and the site's service account.
 * Runs on the glados runner, where the wladminportal service account is on disk.
 *
 * On `pr` it refuses any collection without the PR's prefix (R3.1). On `prod` it refuses writes.
 */
import { initializeApp, cert, getApps } from "firebase-admin/app";
import { getFirestore } from "firebase-admin/firestore";
import { readHostFile } from "./target.mjs";

const HOST_ENV_DIR = "/opt/services/data/app-env";

/**
 * Where the site's service account is, as wl-events resolves it (packages/wl-events/lib/sites.js
 * resolveServiceAccountPath): WL_EVENTS_SA_<SLUG> / WL_CMS_SA_<SLUG> if set, else the host file
 * /opt/services/data/app-env/<slug>-serviceAccountKey.json that the QA deploy makes sure exists.
 */
export function serviceAccountPath(slug, env = process.env) {
  const key = slug.replace(/-/g, "_").toUpperCase();
  return env[`WL_EVENTS_SA_${key}`] || env[`WL_CMS_SA_${key}`] || `${HOST_ENV_DIR}/${slug}-serviceAccountKey.json`;
}

/** Throws unless `name` is allowed for this target. */
export function checkCollection(t, name, { write = false } = {}) {
  if (!name || typeof name !== "string" || name.includes("/")) throw new Error(`Bad collection name: ${name}`);
  if (t.kind === "pr") {
    if (!t.prefix || !name.startsWith(t.prefix)) {
      throw new Error(`Refusing collection "${name}" on a PR run: it must start with "${t.prefix}"`);
    }
  } else if (write) {
    throw new Error(`Refusing to write "${name}": integration tests don't write to prod Firestore`);
  } else if (t.kind !== "prod") {
    throw new Error("No target: set SDET_TARGET");
  }
  return name;
}

/**
 * A guarded Firestore for the site: { col(name), doc(name, id), set, update, del, get, query, raw }.
 * `name` is the unprefixed collection (events-R01); the prefix is added here.
 */
export function siteFirestore(t, slug, { db } = {}) {
  let firestore = db;
  function instance() {
    if (firestore) return firestore;
    const appName = `integration-${slug}`;
    const existing = getApps().find((a) => a.name === appName);
    const app = existing || initializeApp({ credential: cert(JSON.parse(readHostFile(serviceAccountPath(slug)))) }, appName);
    firestore = getFirestore(app);
    return firestore;
  }
  const full = (name) => `${t.prefix}${name}`;
  const ref = (name, id, write) => instance().collection(checkCollection(t, full(name), { write })).doc(id);
  return {
    collectionName: full,
    async get(name, id) {
      const snap = await ref(name, id, false).get();
      return snap.exists ? { id: snap.id, ...snap.data() } : null;
    },
    async set(name, id, data) {
      await ref(name, id, true).set(data);
    },
    async del(name, id) {
      await ref(name, id, true).delete();
    },
    /** Documents where field == value. */
    async where(name, field, value) {
      const snap = await instance().collection(checkCollection(t, full(name))).where(field, "==", value).get();
      return snap.docs.map((d) => ({ id: d.id, ...d.data() }));
    },
    async close() {
      if (firestore && !db) await firestore.terminate().catch(() => {});
    },
  };
}
