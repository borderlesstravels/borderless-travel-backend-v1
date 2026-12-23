const mongoose = require("mongoose");
const schema = new mongoose.Schema(
  {
    // The credit intent id: one preparation per saved selection.
    _id: String,
    owner: { type: mongoose.Schema.Types.ObjectId, required: true },
    firm: { type: String, required: true },
    // The most the customer authorized Borderless to spend on this ticket.
    authorizedFareMinor: { type: String, required: true },
    authorizedAt: { type: Date, required: true },
    state: {
      type: String,
      enum: ["waiting", "ready", "completed", "needs_review"],
      required: true,
    },
    attempts: { type: Number, default: 0 },
    nextAttemptAt: { type: Date, required: true },
    leaseUntil: { type: Date, required: true },
    lastError: String,
    // Encrypted traveller details. Never selected unless explicitly requested.
    iv: { type: String, select: false },
    authTag: { type: String, select: false },
    ciphertext: { type: String, select: false },
    expiresAt: { type: Date, required: true },
  },
  { timestamps: true },
);
schema.index({ state: 1, nextAttemptAt: 1 });
schema.index({ expiresAt: 1 }, { expireAfterSeconds: 0 });
module.exports =
  mongoose.models.CreditPreparation ||
  mongoose.model("CreditPreparation", schema);
