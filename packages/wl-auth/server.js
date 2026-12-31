const path = require("path");
const express = require("express");
const cors = require("cors");
const dotenv = require("dotenv");

const { requireApiKey } = require("./lib/auth");
const { listConfiguredSites, listSites, getSite } = require("./lib/sites");
const { resolveSiteMiddleware } = require("./lib/context");
const { createAuthRouter } = require("./routes/auth");
const { createChangeRequestsRouter } = require("./routes/changeRequests");
const { createSignInEventsRouter } = require("./routes/signInEvents");
const { createWhoamiRouter } = require("./routes/whoami");
const logger = require("./lib/logger");
const { getOrCreateContext } = require("./lib/context");
const { planeConfig, createPlaneClient } = require("./lib/plane");
const { startResolutionWatcher } = require("./lib/resolutions");

dotenv.config({ path: path.join(__dirname, ".env") });
dotenv.config({ path: path.join(__dirname, "../../deploy/local/.env") });

const PORT = Number(process.env.PORT) || 3022;

const app = express();
app.set("trust proxy", 1);
app.use(cors());
app.use(express.json({ limit: "1mb" }));
app.use(express.urlencoded({ extended: true, limit: "1mb" }));

app.get("/health", (_req, res) => {
  res.status(200).json({
    ok: true,
    service: "wl-auth",
    sites: listSites().length,
    configured: listConfiguredSites().length,
  });
});

app.get("/liveness", (_req, res) => {
  res.status(200).json({
    ok: true,
    service: "wl-auth",
    sites: listConfiguredSites(),
    ts: new Date().toISOString(),
  });
});

app.use(requireApiKey);
app.use(resolveSiteMiddleware);
app.use("/site-auth", createAuthRouter());
app.use("/sign-in-events", createSignInEventsRouter());
app.use("/change-requests", createChangeRequestsRouter());
// Server-side "who is this admin" for other WL services (wl-events bookings admin, WL-39).
app.use("/whoami", createWhoamiRouter());

app.use((_req, res) => {
  res.status(404).json({ ok: false, error: "Not found" });
});

app.use((err, _req, res, _next) => {
  logger.error("unhandled_error", { error: err.message });
  res.status(500).json({ ok: false, error: "Internal server error" });
});

app.listen(PORT, () => {
  logger.info("wl_auth_listening", {
    port: PORT,
    configuredSites: listConfiguredSites(),
  });
});

// Email clients when their change request is done (lib/resolutions.js). Needs Plane and site-mail.
if (planeConfig().apiKey && process.env.SITE_MAIL_API_KEY && process.env.CHANGE_REQUEST_RESOLVED_EMAILS !== "off") {
  startResolutionWatcher({
    plane: createPlaneClient(planeConfig()),
    dbForSite: (slug) => {
      const site = getSite(slug);
      if (!site) return null;
      try {
        return getOrCreateContext(site).db;
      } catch (error) {
        logger.warn("change_request_resolved_no_db", { site: slug, error: error.message });
        return null;
      }
    },
  });
}

module.exports = app;
