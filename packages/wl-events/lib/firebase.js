// Copy of wl-forms/lib/firebase.js (WL-28 design, "Copy or extract?": copy): one Firestore per site,
// through the site's service account (the shared wladminportal project for v2 sites).
const fs = require("fs");
const { initializeApp, cert, getApps } = require("firebase-admin/app");
const { getFirestore } = require("firebase-admin/firestore");
const { getSite } = require("./sites");
const logger = require("./logger");

const dbBySlug = new Map();

function getDbForSite(slug) {
  if (dbBySlug.has(slug)) return dbBySlug.get(slug);
  const site = getSite(slug);
  if (!site) throw new Error(`Unknown site '${slug}'`);
  if (!site.serviceAccountPath) {
    throw new Error(`No Firebase service account for site '${slug}'`);
  }
  const serviceAccount = JSON.parse(fs.readFileSync(site.serviceAccountPath, "utf8"));
  const appName = `wl-events-${slug}`;
  const existing = getApps().find((a) => a.name === appName);
  const app = existing || initializeApp({ credential: cert(serviceAccount) }, appName);
  const db = getFirestore(app);
  dbBySlug.set(slug, db);
  logger.info("firebase_app_ready", { site: slug, app: appName });
  return db;
}

/** Tests: use a fake Firestore for a site. */
function setDbForTests(slug, db) {
  if (db) dbBySlug.set(slug, db);
  else dbBySlug.delete(slug);
}

module.exports = { getDbForSite, setDbForTests };
