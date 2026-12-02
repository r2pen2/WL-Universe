const express = require("express");
const { cmsCollection } = require("../lib/cmsCollections");

function textCollectionName(site) {
  if (site.stack === "v2") {
    return cmsCollection(`siteText-${site.siteKey}`);
  }
  return cmsCollection("siteText");
}

function createTextRouter() {
  const router = express.Router();

  router.get("/", (req, res) => {
    const id = req.query.id;
    if (!id) {
      return res.status(400).json({ ok: false, error: "Missing id" });
    }
    const { cache, db } = req.wlCtx;
    const key = `text:${id}`;
    // null = no such document (cached too, so a missing id isn't read on every request)
    const cached = cache.get(key);
    if (cached !== undefined) {
      return cached === null ? res.sendStatus(404) : res.send(cached);
    }
    db.doc(`${textCollectionName(req.wlSite)}/${id}`)
      .get()
      .then((doc) => {
        const text = doc.exists ? doc.data().text : null;
        cache.set(key, text == null ? null : text);
        return text == null ? res.sendStatus(404) : res.send(text);
      })
      .catch(() => res.sendStatus(500));
  });

  router.post("/", (req, res) => {
    const firestoreId = req.body.id;
    const newText = req.body.newText;
    if (!firestoreId) {
      return res.status(400).json({ ok: false, error: "Missing id" });
    }
    const name = textCollectionName(req.wlSite);
    req.wlCtx.db
      .doc(`${name}/${firestoreId}`)
      .set({ text: newText })
      .then(() => {
        req.wlCtx.cache.delete(`text:${firestoreId}`);
        res.sendStatus(200);
      })
      .catch(() => res.sendStatus(500));
  });

  return router;
}

module.exports = { createTextRouter, textCollectionName };
