// middleware/integrationAuth.js
// Server-to-server access for the Skyup CRM (finance panel) — no user login.
// The CRM sends the shared secret in the "x-integration-key" header; it must
// equal CRM_INTEGRATION_KEY in this server's environment. When the variable
// is not set the whole /api/integration API is switched off.
const crypto = require("crypto");

module.exports = function integrationAuth(req, res, next) {
  const expected = String(process.env.CRM_INTEGRATION_KEY || "");
  if (expected.length < 24) {
    return res.status(503).json({ success: false, message: "CRM integration is not configured on this server." });
  }
  const got = String(req.headers["x-integration-key"] || "");
  const a = Buffer.from(got), b = Buffer.from(expected);
  if (a.length !== b.length || !crypto.timingSafeEqual(a, b)) {
    return res.status(401).json({ success: false, message: "Invalid integration key." });
  }
  next();
};
