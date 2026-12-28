// Staff book from the admin site and issue from the provider wallet. Fake provider only.
const test = require("node:test");
const assert = require("node:assert/strict");
const mongoose = require("mongoose");
const jwt = require("jsonwebtoken");
const { MongoMemoryReplSet } = require("mongodb-memory-server");
const gateway = require("../src/api/fetcher");
const sender = require("../src/api/sender");
const email = require("../src/services/emailServices");
const load = (name) => require("../src/models/" + name);
const Booking = load("general/FlightBooking"), Payment = load("general/Payment"),
  Admin = load("admin/Admin"), Session = load("general/SessionStore"), APIToken = load("app-core/APIToken");
const models = [Booking, Payment, Admin, Session, APIToken, load("general/SaleRecord"),
  load("general/BookingAttempt"), load("general/TicketIssueAttempt")];
let repl, server, base, bookCalls, payCalls, issued;
gateway.fetcher_tiqwa = async () => ({ status: 200, data: { reference: "TW1", status: issued ? "issued" : "booked" } });
sender.sender_tiqwa = async (path) => {
  if (path.includes("/flight/pay/")) { payCalls++; issued = true; return { status: 200 }; }
  bookCalls++;
  return { status: 200, data: {
    reference: "TW1", amount: 10000, currency: "NGN", status: "booked", pricing: { payable: 9000 },
    outbound: [{ airline_details: { name: "Local airline", logo: "logo" }, airport_from: "LOS", airport_to: "ABV",
      departure_time: "2030-04-20T10:00:00Z", arrival_time: "2030-04-20T11:00:00Z" }],
  } };
};
// No real email is sent.
email.bookingCreatedEmail = (req, res) => res.json({ success: true });
email.flightTicketIssuedEmail = (req, res) => res.json({ success: true });

const call = (path, { method = "POST", key, data } = {}) => fetch(base + path, {
  method,
  headers: { "Content-Type": "application/json", firm: "site", api_key: "public", ...(key && { "a-x-key": key }) },
  ...(data && { body: JSON.stringify(data) }),
});
const body = (extra = {}) => ({
  contact_details: { c_first_name: "Test", c_last_name: "Person", c_email: "customer@example.test",
    c_phone_number: "08000000000", c_relationship_to_p: "self" },
  passenger_details: [{ first_name: "Test", last_name: "Person", passenger_type: "adult", dob: "1990-01-01",
    gender: "male", title: "Mr", email: "customer@example.test", phone_number: "08000000000" }],
  ...extra,
});
const book = (query, key, extra) => call("/flight/book-flight/OFFER" + query, { key, data: body(extra) });
const issue = (key) => call("/admin-app/booking-management/flight/issue-ticket/TW1", { key });

test.before(async () => {
  repl = await MongoMemoryReplSet.create({ binary: { version: "7.0.14" }, replSet: { count: 1, storageEngine: "wiredTiger" } });
  await mongoose.connect(repl.getUri(), { dbName: "staff-booking-local" });
  await Promise.all(models.map((m) => m.init()));
  process.env.JWT_ADMIN_SECRET_KEY = "local-admin-secret";
  const { createApp } = require("../server/createApp");
  server = createApp().listen(0, "127.0.0.1");
  await new Promise((resolve) => server.once("listening", resolve));
  base = `http://127.0.0.1:${server.address().port}/api/v1`;
});
test.after(async () => {
  if (server) await new Promise((resolve) => server.close(resolve));
  await mongoose.disconnect();
  await repl?.stop();
});
test.beforeEach(async () => {
  await Promise.all(models.map((m) => m.deleteMany({})));
  bookCalls = 0; payCalls = 0; issued = false;
  const admin = await Admin.create({ first_name: "Staff", last_name: "One", email: "staff@example.test",
    password: "test-password", email_verified: true });
  await Session.create({ owner: admin.id, key: "staff",
    value: jwt.sign({ id: admin.id, auth_version: 0 }, process.env.JWT_ADMIN_SECRET_KEY, { expiresIn: "1h" }) });
  await APIToken.create({ firm: "site", api_key: "public", action_by: "test" });
});

test("a staff booking is listed first and issued once from the provider wallet", async () => {
  assert.equal((await book("?admin=true", "staff")).status, 200);
  const saved = await Booking.findOne();
  assert.deepEqual([saved.booking_source, saved.payment_status], ["staff", "paid"]);
  const list = await (await call("/admin-app/booking-management/flight/all-bookings?limit=50", { method: "GET", key: "staff" })).json();
  assert.equal(list.data[0].booking_reference, "TW1");
  assert.equal((await issue("staff")).status, 200);
  assert.equal((await issue("staff")).status, 200);
  assert.equal(payCalls, 1);
  assert.equal((await Booking.findOne()).status, "issued");
});
test("admin=true without a valid staff login makes no booking", async () => {
  for (const key of [undefined, "made-up"]) assert.equal((await book("?admin=true", key)).status, 401);
  assert.equal(bookCalls, 0);
  assert.equal(await Booking.countDocuments(), 0);
});
test("an unpaid customer booking still cannot be ticketed, even with forged fields", async () => {
  assert.equal((await book("", undefined, { staffId: "x", booking_source: "staff", payment_status: "paid" })).status, 200);
  const saved = await Booking.findOne();
  assert.deepEqual([saved.booking_source, saved.payment_status], [undefined, "pending"]);
  assert.equal((await issue("staff")).status, 409);
  // A local paid flag alone is still not proof for a customer booking.
  await Booking.updateOne({}, { $set: { payment_status: "paid" } });
  assert.equal((await issue("staff")).status, 409);
  assert.equal(payCalls, 0);
});
test("issuing still needs a staff login", async () => {
  await book("?admin=true", "staff");
  assert.equal((await issue()).status, 401);
  assert.equal(payCalls, 0);
});
