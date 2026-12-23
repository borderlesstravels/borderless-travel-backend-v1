// End-to-end customer flow over HTTP with an ephemeral database and fake providers.
const test = require("node:test");
const assert = require("node:assert/strict");
const crypto = require("node:crypto");
const mongoose = require("mongoose");
const jwt = require("jsonwebtoken");
const { MongoMemoryReplSet } = require("mongodb-memory-server");
const gateway = require("../src/api/fetcher");
const sender = require("../src/api/sender");
const load = (name) => require("../src/models/" + name);
const Intent = load("general/CreditIntent"),
  Event = load("general/CreditEvent"),
  Link = load("general/CreditLink"),
  Funding = load("general/CreditFundingReview"),
  Fare = load("general/CreditFareReview"),
  Preparation = load("general/CreditPreparation"),
  Booking = load("general/FlightBooking"),
  Payment = load("general/Payment"),
  User = load("user/User"),
  Session = load("general/SessionStore"),
  APIToken = load("app-core/APIToken");
const models = [
  Intent, Event, Link, Funding, Fare, Preparation, Booking, Payment, User, Session, APIToken,
  load("general/CreditAllocation"), load("general/CreditReservation"),
  load("general/SaleRecord"), load("general/PaymentReceipt"),
  load("general/BookingAttempt"), load("general/TicketIssueAttempt"),
  load("general/AuthRateBucket"),
];
const real = { fetcher: gateway.fetcher_tiqwa, sender: sender.sender_tiqwa };
let repl, server, base, owner, fare, quoteStatus, bookCalls, payCalls, issued, payFails;
// Services capture the sender on import, so install the fakes first.
gateway.fetcher_tiqwa = async (path) =>
  path.includes("confirm_price")
    ? { status: quoteStatus, data: { id: "OFFER", currency: "NGN", amount: fare } }
    : { status: 200, data: { reference: "TW1", status: issued ? "issued" : "booked", currency: "NGN", amount: fare } };
sender.sender_tiqwa = async (path) => {
  if (path.includes("/flight/pay/")) {
    payCalls++;
    issued = true;
    return { status: payFails ? 504 : 200 };
  }
  bookCalls++;
  return {
    status: 200,
    data: {
      reference: "TW1", amount: fare, currency: "NGN", status: "booked", pricing: { payable: 9000.25 },
      outbound: [{
        airline_details: { name: "Local airline", logo: "logo" }, airport_from: "LOS", airport_to: "ABV",
        departure_time: "2030-04-20T10:00:00Z", arrival_time: "2030-04-20T11:00:00Z",
      }],
    },
  };
};
const { processCreditPreparations } = require("../src/services/credit-preparation");
const body = (change = {}) => ({
  contact_details: {
    c_first_name: "Credit", c_last_name: "Review", c_email: "customer@example.test",
    c_phone_number: "08000000000", c_relationship_to_p: "self",
  },
  passenger_details: [{
    first_name: "Credit", last_name: "Review", passenger_type: "adult", dob: "1990-01-01",
    gender: "male", title: "Mr", email: "customer@example.test", phone_number: "08000000000",
    documents: { number: "PASSPORT-SECRET" },
  }],
  authorizedFare: 10000.5,
  authorizeTicket: true,
  ...change,
});
const call = (path, { method = "POST", data, key = "session" } = {}) =>
  fetch(base + path, {
    method,
    headers: {
      "Content-Type": "application/json", firm: "site", api_key: "public",
      "x-idempotency-key": "selection", ...(key ? { "u-x-key": key } : {}),
    },
    ...(data ? { body: JSON.stringify(data) } : {}),
  });
const save = async () =>
  (await (await call("/intents", { data: { flightId: "OFFER", origin: "LOS", destination: "ABV" } })).json()).data.id;
const prepare = (id, change, key) => call(`/intents/${id}/prepare`, { data: body(change), key });
const match = (id, loanReference = "LN1", key) => call(`/intents/${id}/match`, { data: { loanReference }, key });
const status = async (id) =>
  (await (await call("/intents?intentId=" + id, { method: "GET" })).json()).data[0];
function deliver(event = "loan.approved", { email = "Customer@example.test", amount = 10000.5, reference = "LN1" } = {}) {
  const raw = JSON.stringify({
    event, reference, occurred_at: "2026-11-11T10:00:00Z",
    data: {
      loan: {
        reference, currency: "NGN", loan_amount: amount, amount_disbursed: amount,
        status: event === "loan.approved" ? "approved" : "pending",
      },
      customer: { email },
    },
  });
  const t = Math.floor(Date.now() / 1000);
  const v1 = crypto.createHmac("sha256", process.env.GOTRIP_WEBHOOK_SECRET).update(`${t}.`).update(raw).digest("hex");
  return fetch(base + "/webhook", {
    method: "POST",
    headers: { "Content-Type": "application/json", "x-idempotency-key": `${reference}:${event}`, "x-lendsqr-signature": `t=${t},v1=${v1}` },
    body: raw,
  });
}
const session = async (user, key) =>
  Session.create({ owner: user.id, key, value: jwt.sign({ id: user.id }, process.env.JWT_USER_SECRET_KEY, { expiresIn: "1h" }) });
const makeUser = (email, verified = true) =>
  User.create({ first_name: "Credit", last_name: "Review", email, password: "test-password", status: "Active", email_verified: verified });

test.before(async () => {
  repl = await MongoMemoryReplSet.create({ binary: { version: "7.0.14" }, replSet: { count: 1, storageEngine: "wiredTiger" } });
  await mongoose.connect(repl.getUri(), { dbName: "credit-prepare-local" });
  await Promise.all(models.map((m) => m.init()));
  Object.assign(process.env, {
    GOTRIP_WEBHOOK_SECRET: "local-webhook-secret", JWT_USER_SECRET_KEY: "local-user-secret",
    JWT_ADMIN_SECRET_KEY: "local-admin-secret", GOTRIP_ENABLED: "true",
  });
  const { createApp } = require("../server/createApp");
  server = createApp().listen(0, "127.0.0.1");
  await new Promise((resolve) => server.once("listening", resolve));
  base = `http://127.0.0.1:${server.address().port}/api/v1/credit`;
});
test.after(async () => {
  gateway.fetcher_tiqwa = real.fetcher;
  sender.sender_tiqwa = real.sender;
  if (server) await new Promise((resolve) => server.close(resolve));
  await mongoose.disconnect();
  if (repl) await repl.stop();
});
test.beforeEach(async () => {
  await Promise.all(models.map((m) => m.deleteMany({})));
  fare = 10000.5; quoteStatus = 200; bookCalls = 0; payCalls = 0; issued = false; payFails = false;
  Object.assign(process.env, {
    CREDIT_TRAVELLER_KEY: Buffer.alloc(32, 7).toString("base64"),
    GOTRIP_ACCOUNTING_ENABLED: "true", GOTRIP_TICKETING_ENABLED: "true", GOTRIP_AUTO_FULFIL_ENABLED: "true",
  });
  const user = await makeUser("customer@example.test");
  owner = user.id;
  await session(user, "session");
  await APIToken.create({ firm: "site", api_key: "public", action_by: "test" });
});

test("save, prepare, match, approve and fulfil issues exactly one ticket", async () => {
  const id = await save();
  assert.equal((await prepare(id)).status, 200);
  assert.equal((await prepare(id)).status, 200);
  await deliver("loan.created");
  assert.equal((await match(id)).status, 200);
  assert.equal((await status(id)).status, "application_received");
  assert.equal((await processCreditPreparations()).completed, 0);
  assert.equal((await deliver()).status, 202);
  const funded = await status(id);
  assert.equal(funded.status, "funding_confirmed");
  assert.equal(funded.fundingStatus, "provider_confirmed");
  assert.equal(funded.approvedAmountMinor, "1000050");
  assert.equal(bookCalls, 0);
  await Promise.all([processCreditPreparations(), processCreditPreparations()]);
  await processCreditPreparations();
  assert.deepEqual([bookCalls, payCalls], [1, 1]);
  assert.equal(await Payment.countDocuments(), 1);
  const done = await status(id);
  assert.equal(done.status, "ticket_issued");
  assert.equal(done.bookingReference, "TW1");
  const stored = await Preparation.findById(id).select("+ciphertext +iv +authTag").lean();
  assert.equal(stored.state, "completed");
  assert.equal(stored.ciphertext, undefined);
});
test("approval arriving before the customer links the loan still funds the trip", async () => {
  const id = await save();
  await prepare(id);
  await deliver();
  assert.equal((await status(id)).fundingStatus, "not_verified");
  assert.equal((await match(id)).status, 200);
  assert.equal((await status(id)).fundingStatus, "provider_confirmed");
  assert.equal((await match(id)).status, 200);
  assert.equal(await Funding.countDocuments(), 1);
});
test("traveller details are encrypted and need a configured key", async () => {
  const id = await save();
  delete process.env.CREDIT_TRAVELLER_KEY;
  assert.equal((await prepare(id)).status, 503);
  process.env.CREDIT_TRAVELLER_KEY = Buffer.alloc(32, 7).toString("base64");
  assert.equal((await prepare(id)).status, 200);
  const raw = JSON.stringify(await mongoose.connection.collection("creditpreparations").findOne());
  assert.ok(!raw.includes("PASSPORT-SECRET") && !raw.includes("08000000000"));
  assert.ok(!("ciphertext" in (await Preparation.findById(id).lean())));
});
test("prepare rejects missing sign-in, consent, foreign trips, other emails and changed fares", async () => {
  const id = await save();
  const other = await makeUser("other@example.test");
  await session(other, "other");
  assert.equal((await prepare(id, {}, null)).status, 401);
  assert.equal((await prepare(id, {}, "other")).status, 404);
  assert.equal((await prepare(id, { authorizeTicket: false })).status, 400);
  assert.equal((await prepare(id, { authorizedFare: "free" })).status, 400);
  assert.equal((await prepare(id, { contact_details: { ...body().contact_details, c_email: "x@example.test" } })).status, 403);
  assert.equal((await prepare(id, { authorizedFare: 9999 })).status, 409);
  quoteStatus = 404;
  assert.equal((await prepare(id)).status, 503);
  assert.equal(await Preparation.countDocuments(), 0);
});
test("a loan can only be linked by its verified email owner, once, with limited attempts", async () => {
  const id = await save();
  await deliver("loan.approved", { email: "someone@example.test" });
  assert.equal((await match(id)).status, 404);
  assert.equal((await match(id, "UNKNOWN")).status, 404);
  await deliver("loan.approved", { reference: "LN2" });
  await User.updateOne({ _id: owner }, { email_verified: false });
  assert.equal((await match(id, "LN2")).status, 404);
  await User.updateOne({ _id: owner }, { email_verified: true });
  const second = await Intent.create({ owner, requestKey: "second", contextHash: "h", flightId: "OFFER" });
  assert.equal((await match(id, "LN2")).status, 200);
  assert.equal((await match(second.id, "LN2")).status, 409);
  for (let i = 0; i < 10; i++) await match(id, "UNKNOWN");
  assert.equal((await match(id, "UNKNOWN")).status, 429);
  assert.equal(await Link.countDocuments(), 1);
});
test("a fare that moved after funding is held for staff without booking", async () => {
  const id = await save();
  await prepare(id);
  await deliver();
  await match(id);
  fare = 12000;
  assert.equal((await processCreditPreparations()).needsReview, 1);
  assert.equal(bookCalls, 0);
  assert.equal((await status(id)).fareReviewStatus, "shortfall");
  assert.equal((await Preparation.findById(id)).state, "needs_review");
});
test("funding equal to a higher fare cannot exceed the authorized amount", async () => {
  const id = await save();
  await prepare(id);
  fare = 12000;
  await deliver("loan.approved", { amount: 12000 });
  await match(id);
  assert.equal((await processCreditPreparations()).needsReview, 1);
  assert.equal(bookCalls, 0);
});
test("an uncertain ticket purchase is reconciled without paying twice", async () => {
  const id = await save();
  await prepare(id);
  await deliver();
  await match(id);
  payFails = true;
  assert.equal((await processCreditPreparations()).retrying, 1);
  await Preparation.updateOne({ _id: id }, { nextAttemptAt: new Date(0) });
  assert.equal((await processCreditPreparations()).completed, 1);
  assert.deepEqual([bookCalls, payCalls], [1, 1]);
});
test("automatic fulfilment stays off without its flag, and staff links are picked up when on", async () => {
  const id = await save();
  await prepare(id);
  await deliver();
  await Link.create({ intent: id, loanReference: "LN1", reviewedBy: new mongoose.Types.ObjectId(), reason: "Staff verified identity" });
  process.env.GOTRIP_AUTO_FULFIL_ENABLED = "false";
  assert.equal((await processCreditPreparations()).enabled, false);
  assert.equal(bookCalls, 0);
  process.env.GOTRIP_AUTO_FULFIL_ENABLED = "true";
  assert.equal((await processCreditPreparations()).completed, 1);
  assert.equal(await Booking.countDocuments({ status: "issued" }), 1);
});
test("application history pages without repeats and rejects bad filters", async () => {
  await Intent.insertMany(Array.from({ length: 51 }, (_, i) => ({ owner, requestKey: "p" + i, contextHash: "h", flightId: "OFFER" })));
  const first = await (await call("/intents", { method: "GET" })).json();
  const next = await (await call("/intents?before=" + first.nextCursor, { method: "GET" })).json();
  assert.deepEqual([first.data.length, next.data.length, next.nextCursor], [50, 1, null]);
  assert.equal((await call("/intents?before=bad", { method: "GET" })).status, 400);
});
