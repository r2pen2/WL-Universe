const express = require("express");
const fs = require("fs");
const path = require("path");
const { cmsCollection } = require("../lib/cmsCollections");

function imagesCollectionName(site) {
  if (site.stack === "v2") {
    return cmsCollection(`siteImages-${site.siteKey}`);
  }
  return cmsCollection("siteImages");
}

function createImagesRouter() {
  const router = express.Router();

  router.get("/", (req, res) => {
    const id = req.query.id;
    if (!id) {
      return res.status(400).json({ ok: false, error: "Missing id" });
    }
    const { cache, db } = req.wlCtx;
    const key = `image:${id}`;
    // null = no such document
    const cached = cache.get(key);
    if (cached !== undefined) {
      return cached === null ? res.sendStatus(404) : res.json(cached);
    }
    db.doc(`${imagesCollectionName(req.wlSite)}/${id}`)
      .get()
      .then((doc) => {
        const image = doc.exists ? doc.data() : null;
        cache.set(key, image);
        return image ? res.json(image) : res.sendStatus(404);
      })
      .catch(() => res.sendStatus(500));
  });

  router.post("/", (req, res) => {
    if (!req.files || !req.files.file) {
      return res.status(400).json({ ok: false, error: "Missing file" });
    }
    const fileName = req.body.fileName;
    const firestoreId = req.body.firestoreId;
    const oldFileName = req.body.oldFileName;
    if (!fileName || !firestoreId) {
      return res
        .status(400)
        .json({ ok: false, error: "Missing fileName or firestoreId" });
    }

    const newSource = `images/${fileName}`;
    const targetPath = path.join(req.wlCtx.imagesDir, fileName);
    fs.writeFile(targetPath, req.files.file.data, (err) => {
      if (err) {
        return res.sendStatus(500);
      }
      const name = imagesCollectionName(req.wlSite);
      req.wlCtx.db
        .doc(`${name}/${firestoreId}`)
        .set({ source: newSource, fileName })
        .then(() => {
          req.wlCtx.cache.delete(`image:${firestoreId}`);
          res.sendStatus(200);
          if (oldFileName) {
            const deletePath = path.join(req.wlCtx.imagesDir, oldFileName);
            fs.rm(deletePath, () => {});
          }
        })
        .catch(() => res.sendStatus(500));
    });
  });

  return router;
}

module.exports = { createImagesRouter, imagesCollectionName };
