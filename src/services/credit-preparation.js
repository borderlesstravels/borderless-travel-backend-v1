const crypto = require("node:crypto");
const mongoose = require("mongoose");
const Preparation = require("../models/general/CreditPreparation");
const Intent = require("../models/general/CreditIntent");
const Link = require("../models/general/CreditLink");
const Event = require("../models/general/CreditEvent");
const Funding = require("../models/general/CreditFundingReview");
const Allocation = require("../models/general/CreditAllocation");
const Reservation = require("../models/general/CreditReservation");
const User = require("../models/user/User");
const gateway = require("../api/fetcher");
const { nairaToMinor, text } = require("./gotrip");
const { PaymentError } = require("./payment-integrity");
const { attemptKey } = require("./create-flight-booking");
const { recordProviderFunding, recheckFare } = require("./credit-reconciliation");
const { reserveCreditBooking } = require("./allocate-credit");
const { issueFlightTicket } = require("./issue-flight-ticket");

const RETENTION_MS = 30 * 24 * 60 * 60 * 1000;
// Longer than the 60 second function limit, so two workers never overlap.
const LEASE_MS = 3 * 60 * 1000;
const RETRY_MS = 5 * 60 * 1000;
const MAX_ATTEMPTS = 12;
const fail = (message, status) => {
  throw new PaymentError(message, status);
};

function travellerKey() {
  const value = process.env.CREDIT_TRAVELLER_KEY || "";
  const key = Buffer.from(value, "base64");
  if (key.length !== 32 || key.toString("base64") !== value)
    fail("Travel on Credit is temporarily unavailable. Please contact our team.", 503);
  return key;
}
function encrypt(value, id) {
  const iv = crypto.randomBytes(12);
  const cipher = crypto.createCipheriv("aes-256-gcm", travellerKey(), iv);
  cipher.setAAD(Buffer.from(id)); // Records cannot be swapped between selections.
  const data = Buffer.concat([cipher.update(JSON.stringify(value)), cipher.final()]);
  return {
    iv: iv.toString("base64"),
    authTag: cipher.getAuthTag().toString("base64"),
    ciphertext: data.toString("base64"),
  };
}
function decrypt(record) {
  const decipher = crypto.createDecipheriv(
    "aes-256-gcm",
    travellerKey(),
    Buffer.from(record.iv, "base64"),
  );
  decipher.setAAD(Buffer.from(record._id));
  decipher.setAuthTag(Buffer.from(record.authTag, "base64"));
  return JSON.parse(
    Buffer.concat([
      decipher.update(Buffer.from(record.ciphertext, "base64")),
      decipher.final(),
    ]).toString(),
  );
}
const positiveMinor = (value) => {
  try {
    const amount = nairaToMinor(value);
    return amount && BigInt(amount) > 0n ? amount : null;
  } catch {
    return null;
  }
};

async function prepareCredit({ intentId, userId, firm, apiKey, input }) {
  travellerKey();
  if (!mongoose.isValidObjectId(intentId)) fail("Invalid credit selection", 400);
  if (input?.authorizeTicket !== true)
    fail("Authorize ticket issuance to continue", 400);
  const authorizedFareMinor = positiveMinor(input.authorizedFare);
  if (!authorizedFareMinor) fail("A valid fare is required", 400);
  const passengers = input.passenger_details;
  if (!Array.isArray(passengers) || !passengers.length || passengers.length > 9)
    fail("Between one and nine travellers are required", 400);
  const intent = await Intent.findOne({ _id: intentId, owner: userId });
  const user = await User.findById(userId);
  if (!intent || !user) fail("Selection not found", 404);
  if (input.contact_details?.c_email !== user.email)
    fail("Use your Borderless account email as the contact email", 403);

  const id = String(intent._id);
  const body = {
    contact_details: input.contact_details,
    passenger_details: passengers,
  };
  const reservation = await Reservation.findById(id);
  if (
    reservation &&
    (reservation.firm !== firm ||
      reservation.bodyHash !== attemptKey(firm, intent.flightId, body))
  )
    fail("This trip already has a reservation with different details. Contact our team.", 409);
  if (await Allocation.exists({ intent: id })) return { id, state: "completed" };

  let quote;
  try {
    quote = await gateway.fetcher_tiqwa(
      `/flight/confirm_price/${encodeURIComponent(intent.flightId)}`,
      {},
      gateway.QUOTE_TIMEOUT_MS,
    );
  } catch {
    quote = null;
  }
  if (quote?.status !== 200)
    fail("We could not confirm this fare. Please search for the flight again.", 503);
  if (quote.data?.id !== intent.flightId || quote.data.currency !== "NGN")
    fail("This fare cannot be used with Travel on Credit", 409);
  if (positiveMinor(quote.data.amount) !== authorizedFareMinor)
    fail("The fare has changed. Refresh the page to review the new price.", 409);

  const now = new Date();
  const funded = await Funding.exists({ intent: id });
  const values = {
    owner: user._id,
    firm,
    authorizedFareMinor,
    authorizedAt: now,
    state: funded ? "ready" : "waiting",
    attempts: 0,
    nextAttemptAt: now,
    leaseUntil: new Date(0),
    expiresAt: new Date(now.getTime() + RETENTION_MS),
    ...encrypt({ body, apiKey }, id),
  };
  try {
    // A worker holding the lease makes this miss and collide on _id.
    await Preparation.findOneAndUpdate(
      { _id: id, leaseUntil: { $lte: now }, state: { $ne: "completed" } },
      { $set: values, $unset: { lastError: 1 } },
      { upsert: true },
    );
  } catch (error) {
    if (error.code !== 11000) throw error;
    fail("This trip is already being processed. Please check your dashboard.", 409);
  }
  return { id, state: values.state };
}

// Funding is recorded only from a signed, consistent approval on a linked loan.
async function advanceLinkedCredit(intentId) {
  const funding = await recordProviderFunding(intentId);
  await Preparation.updateOne(
    { _id: String(intentId), state: "waiting" },
    { $set: { state: "ready", nextAttemptAt: new Date() } },
  );
  return funding;
}

async function advanceLoan(loanReference) {
  const link = await Link.findOne({ loanReference }).lean();
  return link ? advanceLinkedCredit(link.intent) : null;
}

async function matchCustomerLoan({ intentId, userId, loanReference }) {
  const reference = text(loanReference);
  if (!mongoose.isValidObjectId(intentId) || !reference)
    fail("A valid GoTrip reference is required", 400);
  const intent = await Intent.findOne({ _id: intentId, owner: userId }).lean();
  const user = await User.findById(userId).select("email email_verified").lean();
  const notFound = () =>
    fail("We could not match that reference to your verified email", 404);
  if (!intent || !user?.email_verified) notFound();
  const events = await Event.find({ loanReference: reference }).lean();
  const emails = new Set(events.map((e) => e.customerEmail).filter(Boolean));
  // Same reply for unknown and foreign loans, so references cannot be probed.
  if (
    !events.some((e) => e.disposition === "application" && e.customerEmail) ||
    emails.size !== 1 ||
    !emails.has(user.email.trim().toLowerCase())
  )
    notFound();
  try {
    await Link.create({
      intent: intentId,
      loanReference: reference,
      source: "customer",
      reason: "Customer reference matched the verified account email",
    });
  } catch (error) {
    if (error.code !== 11000) throw error;
    if (!(await Link.exists({ intent: intentId, loanReference: reference })))
      fail("This trip or GoTrip reference is already linked. Contact our team.", 409);
  }
  try {
    await advanceLinkedCredit(intentId);
  } catch (error) {
    if (!error.status) throw error; // Not approved yet: the webhook will continue.
  }
}

async function fulfil(record) {
  const intentId = record._id;
  let allocation = await Allocation.findOne({ intent: intentId }).lean();
  if (!allocation) {
    if (!record.ciphertext) fail("Traveller details are no longer available", 409);
    const { body, apiKey } = decrypt(record);
    const fare = await recheckFare(intentId);
    if (fare.outcome !== "matched")
      fail(`Fare ${fare.outcome}: funding does not equal the current fare`, 409);
    if (BigInt(fare.amountMinor) > BigInt(record.authorizedFareMinor))
      fail("The current fare is above the amount the customer authorized", 409);
    ({ allocation } = await reserveCreditBooking({
      intentId,
      userId: String(record.owner),
      firm: record.firm,
      apiKey,
      body,
    }));
  }
  if (process.env.GOTRIP_TICKETING_ENABLED !== "true") return;
  try {
    await issueFlightTicket({
      firm: allocation.firm,
      reference: allocation.bookingReference,
      admin: "gotrip-auto",
    });
  } catch (error) {
    // Ticket retries only read provider state; they never repeat the purchase.
    error.retryable = true;
    throw error;
  }
}

async function processCreditPreparations({ limit = 2 } = {}) {
  const summary = { completed: 0, retrying: 0, needsReview: 0 };
  if (
    ["GOTRIP_ENABLED", "GOTRIP_ACCOUNTING_ENABLED", "GOTRIP_AUTO_FULFIL_ENABLED"].some(
      (flag) => process.env[flag] !== "true",
    )
  )
    return { enabled: false, ...summary };

  // Recover staff-made links and approvals whose webhook follow-up was cut short.
  const waiting = await Preparation.find({ state: "waiting" })
    .sort({ updatedAt: -1 })
    .limit(500)
    .select("_id")
    .lean();
  const links = await Link.find({
    intent: { $in: waiting.map((item) => item._id) },
  }).lean();
  for (const link of links) {
    try {
      await advanceLinkedCredit(link.intent);
    } catch (error) {
      if (!error.status) throw error;
    }
  }

  for (let i = 0; i < limit; i++) {
    const now = new Date();
    const record = await Preparation.findOneAndUpdate(
      { state: "ready", nextAttemptAt: { $lte: now }, leaseUntil: { $lte: now } },
      {
        $set: { leaseUntil: new Date(now.getTime() + LEASE_MS) },
        $inc: { attempts: 1 },
      },
      { sort: { nextAttemptAt: 1 }, new: true },
    )
      .select("+iv +authTag +ciphertext")
      .lean();
    if (!record) break;
    try {
      await fulfil(record);
      await Preparation.updateOne(
        { _id: record._id },
        {
          $set: { state: "completed", leaseUntil: new Date(0) },
          $unset: { iv: 1, authTag: 1, ciphertext: 1, lastError: 1 },
        },
      );
      summary.completed++;
    } catch (error) {
      // Unexpected and temporary failures may retry: provider bookings are guarded
      // by a durable attempt record. Business rejections wait for staff.
      const retry =
        record.attempts < MAX_ATTEMPTS &&
        (error.retryable || !error.status || error.status === 503);
      await Preparation.updateOne(
        { _id: record._id },
        {
          $set: {
            state: retry ? "ready" : "needs_review",
            leaseUntil: new Date(0),
            nextAttemptAt: new Date(Date.now() + RETRY_MS),
            lastError: error.status ? error.message : "Unexpected processing failure",
          },
        },
      );
      console.error("Credit fulfilment stopped", { intent: record._id, retry });
      summary[retry ? "retrying" : "needsReview"]++;
    }
  }
  return { enabled: true, ...summary };
}

module.exports = {
  prepareCredit,
  matchCustomerLoan,
  advanceLoan,
  processCreditPreparations,
};
