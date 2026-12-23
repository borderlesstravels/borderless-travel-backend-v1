const test = require("node:test");
const assert = require("node:assert/strict");
const http = require("node:http");
const APIToken = require("../src/models/app-core/APIToken");
const fetcher = require("../src/api/fetcher");
const { flightOfferSearch, confirmFlightPrice } = require("../src/controllers/website/flight-controller");
let server, delay;
const original = APIToken.findOne;
test.before(async () => {
  server = http.createServer((req, res) =>
    setTimeout(() => { res.setHeader("Content-Type", "application/json"); res.end('[{"id":"OFFER"}]'); }, delay));
  server.listen(0, "127.0.0.1");
  await new Promise((resolve) => server.once("listening", resolve));
  process.env.TIQWA_FLIGHT_API = `http://127.0.0.1:${server.address().port}`;
  APIToken.findOne = async () => ({ api_key: "public" });
});
test.after(() => { APIToken.findOne = original; server.closeAllConnections(); server.close(); });
const run = async (handler) => {
  const res = { status(code) { this.code = code; return this; }, json(body) { this.body = body; return this; } };
  await handler({ headers: { firm: "site", api_key: "public" }, params: { flight_id: "OFFER" }, body: {} }, res);
  return res;
};
test("each provider call honours its own time limit", async () => {
  delay = 200;
  assert.equal(await fetcher.fetcher_tiqwa("/flight/search", {}, 40), undefined);
  assert.equal((await fetcher.fetcher_tiqwa("/flight/search", {}, 2000)).status, 200);
});
test("a search slower than the old 15 second limit still returns flights", async () => {
  delay = 16500;
  const [search, quote] = await Promise.all([run(flightOfferSearch), run(confirmFlightPrice)]);
  assert.equal(search.code, 200);
  assert.equal(search.body.data[0].id, "OFFER");
  assert.equal(quote.code, 200);
  assert.ok(fetcher.SEARCH_TIMEOUT_MS < 60000);
});
test("an unreachable provider is reported as a timeout, not an authorisation failure", async () => {
  const url = process.env.TIQWA_FLIGHT_API;
  process.env.TIQWA_FLIGHT_API = "http://127.0.0.1:1";
  assert.equal((await run(flightOfferSearch)).code, 504);
  assert.equal((await run(confirmFlightPrice)).code, 504);
  process.env.TIQWA_FLIGHT_API = url;
});
