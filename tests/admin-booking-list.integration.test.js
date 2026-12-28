const test = require("node:test");
const assert = require("node:assert/strict");
const mongoose = require("mongoose");
const { MongoMemoryServer } = require("mongodb-memory-server");
const helpers = require("../src/utils/helpers");
helpers.verifyAPIToken = async () => true;
const Booking = require("../src/models/general/FlightBooking");
const { allFlightBookings } = require("../src/controllers/admin/admin-booking-controller");

let mongo;
const list = async (query = {}, id = "admin") => {
  const res = {
    statusCode: 200,
    status(code) { this.statusCode = code; return this; },
    json(body) { this.body = body; return this; },
    send(body) { this.body = body; return this; },
  };
  await allFlightBookings({ id, headers: { firm: "firm-a", api_key: "key" }, query }, res);
  return { status: res.statusCode, data: res.body?.data };
};
const record = (reference, firm = "firm-a") => ({
  owner: "a@example.test", firm, api_key: "secret", airline: "Test", airline_logo: "logo",
  departure_time: "2030-01-01", arrival_time: "2030-01-01", origin_code: "LOS", destination_code: "ABV",
  origin: "LOS", destination: "ABV", price: 100, status: "booked", booking_reference: reference,
  contact_relationship: "self", trip_type: "one-way",
});

test.before(async () => {
  mongo = await MongoMemoryServer.create();
  await mongoose.connect(mongo.getUri());
  // Bypass unrelated required fields; the list only depends on these values.
  await Booking.collection.insertMany(Array.from({ length: 120 }, (_, i) => record(`REF${i}`)));
  await Booking.collection.insertOne(record("OTHER", "firm-b"));
});
test.after(async () => { await mongoose.disconnect(); await mongo?.stop(); });

test("a new booking is first even when older bookings fill the page", async () => {
  const { data } = await list({ limit: "50" });
  assert.equal(data.length, 50);
  assert.equal(data[0].booking_reference, "REF119");
  assert.ok(!JSON.stringify(data).includes("secret"));
});

test("paging with before reaches every booking once and then stops", async () => {
  const seen = [];
  let before;
  for (let page = 0; page < 5; page++) {
    const { data } = await list({ limit: "50", ...(before && { before }) });
    seen.push(...data.map((b) => b.booking_reference));
    if (data.length < 50) break;
    before = String(data[49]._id);
  }
  assert.deepEqual(seen, Array.from({ length: 120 }, (_, i) => `REF${119 - i}`));
});

test("bad cursors and unauthenticated requests are refused", async () => {
  assert.equal((await list({ before: "nope" })).status, 400);
  assert.equal((await list({ before: { $gt: "" } })).status, 400);
  assert.equal((await list({}, null)).status, 401);
});
