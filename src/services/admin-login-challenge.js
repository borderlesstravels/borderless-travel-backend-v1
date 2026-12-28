const crypto = require("crypto");
const Token = require("../models/admin/AdminLoginToken");
const { PaymentError } = require("./payment-integrity");
const hash = value => crypto.createHash("sha256").update(value).digest("hex");
const credentialDigest = admin => hash(JSON.stringify([admin.password, admin.email, admin.email_verified, admin.auth_version || 0]));
// Admins sign in with their password only. The challenge is a one-time proof that
// the password step was passed; no code is sent or checked.

function challengeFilter(admin, challenge) {
  const match = typeof challenge === "string" && /^([a-f0-9]{24})\.([A-Za-z0-9_-]{43})$/.exec(challenge);
  if (!match || !admin.email_verified) throw new PaymentError("Please start again with your admin password", 401);
  return { _id: match[1], owner: admin._id, challenge_hash: hash(match[2]),
    credential_digest: credentialDigest(admin), expires_at: { $gt: new Date() } };
}

async function startAdminChallenge(admin) {
  if (!admin.email_verified || !admin.password) throw new PaymentError("Admin account is not verified", 401);
  const secret = crypto.randomBytes(32).toString("base64url");
  const token = await Token.create({ owner: admin._id, token: "password-only",
    challenge_hash: hash(secret), credential_digest: credentialDigest(admin), expires_at: new Date(Date.now() + 900000) });
  return { login_challenge: `${token._id}.${secret}` };
}

async function consumeAdminChallenge(admin, challenge) {
  const filter = challengeFilter(admin, challenge);
  const consumed = await Token.findOneAndDelete(filter);
  if (!consumed) throw new PaymentError("Login challenge has expired or already been used", 401);
}

module.exports = { startAdminChallenge, consumeAdminChallenge };
