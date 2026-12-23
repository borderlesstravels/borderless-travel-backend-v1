// Continues funded Travel on Credit trips. Schedule every few minutes.
// Protected with CRON_SECRET; does nothing unless GOTRIP_AUTO_FULFIL_ENABLED=true.

const { connect } = require("../../../db");
const {
  processCreditPreparations,
} = require("../../../src/services/credit-preparation");

async function handler(req, res) {
  if (req.method !== "GET" && req.method !== "POST") {
    res.setHeader("Allow", "GET, POST");
    return res.status(405).json({ ok: false, message: "Method not allowed" });
  }

  const secret = process.env.CRON_SECRET;
  const auth = req.headers.authorization || "";
  const token = auth.startsWith("Bearer ")
    ? auth.slice(7)
    : req.headers["x-cron-secret"];

  if (!secret || token !== secret) {
    return res.status(401).json({ ok: false, message: "Unauthorized" });
  }

  try {
    await connect();
  } catch (err) {
    console.error(err);
    return res.status(503).json({ ok: false, message: "Database unavailable" });
  }

  try {
    return res.status(200).json({ ok: true, ...(await processCreditPreparations()) });
  } catch (err) {
    console.error("Credit processing failed:", err?.message);
    return res.status(500).json({ ok: false, message: "Processing failed" });
  }
}

export default handler;
