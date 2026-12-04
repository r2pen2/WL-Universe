// Copy of site-billing/lib/auth.js (WL-28 design, "Copy or extract?": copy), for WL_EVENTS_API_KEY.
/**
 * Bearer API key auth for wl-events operator endpoints (/v1/connect/*).
 * Expects Authorization: Bearer <WL_EVENTS_API_KEY>
 */
function requireApiKey(req, res, next) {
  const expected = process.env.WL_EVENTS_API_KEY;
  if (!expected) {
    return res.status(500).json({
      ok: false,
      error: "WL_EVENTS_API_KEY is not configured on the server",
    });
  }

  const header = req.get("authorization") || "";
  const match = /^Bearer\s+(.+)$/i.exec(header.trim());
  const token = match ? match[1].trim() : "";

  if (!token || token !== expected) {
    return res.status(401).json({
      ok: false,
      error: "Unauthorized",
    });
  }

  return next();
}

module.exports = { requireApiKey };
