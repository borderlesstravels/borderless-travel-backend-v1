const mongoose = require("mongoose");
const schema = new mongoose.Schema(
  {
    intent: {
      type: mongoose.Schema.Types.ObjectId,
      required: true,
      unique: true,
    },
    loanReference: { type: String, required: true, unique: true },
    source: { type: String, enum: ["staff", "customer"], default: "staff" },
    reviewedBy: {
      type: mongoose.Schema.Types.ObjectId,
      required() {
        return this.source !== "customer";
      },
    },
    reason: { type: String, required: true },
  },
  { timestamps: true },
);
// Immutable identity reconciliation. This is not payment confirmation.
module.exports =
  mongoose.models.CreditLink || mongoose.model("CreditLink", schema);
