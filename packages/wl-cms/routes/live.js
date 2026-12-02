const express = require("express");

/**
 * BTB-style live collection GETs: /testimonials, /offerings, /staff
 * Only served when the resolved site declares liveCollections.
 */
function createLiveRouter() {
  const router = express.Router();

  function handleLive(collectionName) {
    return (req, res) => {
      const allowed = req.wlSite.liveCollections || [];
      if (!allowed.includes(collectionName)) {
        return res.status(404).json({
          ok: false,
          error: `Site '${req.wlSite.slug}' does not expose /${collectionName}`,
        });
      }
      const key = `live:${collectionName}`;
      const cached = req.wlCtx.cache.get(key);
      if (cached !== undefined) {
        return res.json(cached);
      }
      req.wlCtx.db
        .collection(collectionName)
        .get()
        .then((snap) => {
          const list = [];
          snap.forEach((doc) => {
            const dataWithId = doc.data();
            dataWithId.id = doc.id;
            list.push(dataWithId);
          });
          req.wlCtx.cache.set(key, list);
          res.json(list);
        })
        .catch(() => res.sendStatus(500));
    };
  }

  router.get("/testimonials", handleLive("testimonials"));
  router.get("/offerings", handleLive("offerings"));
  router.get("/staff", handleLive("staff"));

  return router;
}

module.exports = { createLiveRouter };
