const express = require("express");
const { cmsCollection } = require("../lib/cmsCollections");

// Collections that are always per-site when the site has a siteKey, even on v1-model sites (ANDC
// shares the wladminportal project, so an unscoped "siteContacts" there would be shared).
const ALWAYS_SCOPED = new Set(["siteContacts"]);

// Collections owned by other services that hold private data: wl-events' ticket buyers and its
// counters (WL-28), and its bookings and their day locks (WL-39). The CMS key ships to browsers, so /site-models must never read or write them,
// under any spelling (plain, site-scoped, or with a QA prefix).
const PRIVATE_COLLECTION = /(^|-)(registrations|eventCounters|stripeEvents|bookings|roomDays)(-|$)/;

/** True for collections /site-models refuses: users, and other services' private data. */
function isPrivateCollection(name) {
  return name === "users" || PRIVATE_COLLECTION.test(String(name));
}

function modelCollectionName(site, logicalName) {
  if (site.modelsStack === "v2" || (site.siteKey && ALWAYS_SCOPED.has(logicalName))) {
    return cmsCollection(`${logicalName}-${site.siteKey}`);
  }
  return cmsCollection(logicalName);
}

function createModelsRouter() {
  const router = express.Router();

  router.get("/", async (req, res) => {
    const collection = req.query.collection;
    if (!collection) {
      return res.status(400).json({ ok: false, error: "Missing collection" });
    }
    if (isPrivateCollection(collection)) {
      return res.sendStatus(403);
    }

    const ctx = req.wlCtx;
    const key = `model:${collection}`;
    const cached = ctx.cache.get(key);
    if (cached !== undefined) {
      return res.json(cached);
    }

    const remote = modelCollectionName(req.wlSite, collection);
    try {
      const snapshot = await ctx.db.collection(remote).get();
      const sendList = [];
      snapshot.forEach((doc) => {
        const dataWithId = doc.data();
        dataWithId.id = doc.id;
        sendList.push(dataWithId);
      });
      ctx.cache.set(key, sendList);
      res.json(sendList);
    } catch (error) {
      res.status(500).json({ ok: false, error: error.message });
    }
  });

  router.post("/", (req, res) => {
    const collection = req.body.collection;
    if (!collection) {
      return res.status(400).json({ ok: false, error: "Missing collection" });
    }
    if (isPrivateCollection(collection)) {
      return res.sendStatus(403);
    }

    const remote = modelCollectionName(req.wlSite, collection);
    const db = req.wlCtx.db;
    const saved = () => {
      req.wlCtx.cache.delete(`model:${collection}`);
      res.sendStatus(200);
    };

    if (req.body.action === "delete") {
      return db
        .doc(`${remote}/${req.body.documentId}`)
        .delete()
        .then(saved)
        .catch(() => res.sendStatus(500));
    }
    if (req.body.action === "create") {
      return db
        .collection(remote)
        .add(req.body.documentData)
        .then(saved)
        .catch(() => res.sendStatus(500));
    }

    return db
      .doc(`${remote}/${req.body.documentId}`)
      .set(req.body.documentData)
      .then(saved)
      .catch(() => res.sendStatus(500));
  });

  return router;
}

module.exports = { createModelsRouter, modelCollectionName, isPrivateCollection };
