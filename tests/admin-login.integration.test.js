// Admin sign-in with password only, using the same requests as the live admin page.
const test = require("node:test");
const assert = require("node:assert/strict");
const mongoose = require("mongoose");
const bcrypt = require("bcryptjs");
const { MongoMemoryReplSet } = require("mongodb-memory-server");
const email = require("../src/services/emailServices");
const Admin = require("../src/models/admin/Admin");
const Session = require("../src/models/general/SessionStore");
const Challenge = require("../src/models/admin/AdminLoginToken");
const Bucket = require("../src/models/general/AuthRateBucket");
// No real email: the "new login" notice is best-effort and not under test.
email.loginSuccessfulEmail = (req, res) => res.json({ success: true, user: { id: req.body.user._id }, token: req.body.token });

let repl, server, base, admin;
const post = (path, data) => fetch(`${base}/admin-auth${path}`, {
  method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify(data),
});
const login = (password = "correct-pass") => post("/login", { idString: "staff@example.test", password });

test.before(async () => {
  repl = await MongoMemoryReplSet.create({ binary: { version: "7.0.14" }, replSet: { count: 1, storageEngine: "wiredTiger" } });
  await mongoose.connect(repl.getUri(), { dbName: "admin-login-local" });
  process.env.JWT_ADMIN_SECRET_KEY = "local-admin-secret";
  // Email settings are absent on purpose: login must not depend on email.
  for (const key of ["EMAIL_HOST", "EMAIL_USER", "EMAIL_PASS"]) process.env[key] = "";
  const { createApp } = require("../server/createApp");
  server = createApp().listen(0, "127.0.0.1");
  await new Promise((resolve) => server.once("listening", resolve));
  base = `http://127.0.0.1:${server.address().port}/api/v1/admin-app`;
});
test.after(async () => {
  if (server) await new Promise((resolve) => server.close(resolve));
  await mongoose.disconnect();
  await repl?.stop();
});
test.beforeEach(async () => {
  await Promise.all([Admin, Session, Challenge, Bucket].map((m) => m.deleteMany({})));
  admin = await Admin.create({ first_name: "Staff", last_name: "One", email: "staff@example.test",
    password: bcrypt.hashSync("correct-pass", 4), email_verified: true });
});

test("the right password signs in whatever is typed in the code box", async () => {
  for (const otp of ["0000", "x"]) {
    const first = await login();
    const body = await first.json();
    assert.equal(first.status, 200);
    assert.equal(body.adminId, admin.id);
    assert.equal(body.otp, undefined);
    const second = await post("/verify-login", { userId: body.adminId, login_challenge: body.login_challenge, otp });
    assert.equal(second.status, 200);
    const check = await fetch(`${base}/admin-auth/check-session`, { headers: { "a-x-key": second.headers.get("a-x-key") } });
    assert.equal(check.status, 200);
  }
});
test("a wrong password gets nothing", async () => {
  const response = await login("wrong-pass");
  assert.equal(response.status, 401);
  assert.equal((await response.json()).login_challenge, undefined);
  assert.equal(await Challenge.countDocuments(), 0);
});
test("the password step cannot be skipped", async () => {
  assert.equal((await post("/verify-login", { userId: admin.id, otp: "0000" })).status, 401);
  const resend = await (await post("/resend-login-otp", { userId: admin.id })).json();
  assert.equal(resend.login_challenge, undefined);
  const made = `${new mongoose.Types.ObjectId()}.${"a".repeat(43)}`;
  assert.equal((await post("/verify-login", { userId: admin.id, login_challenge: made, otp: "0000" })).status, 401);
  assert.equal(await Session.countDocuments(), 0);
});
test("a password proof works once and only for its own admin", async () => {
  const { login_challenge } = await (await login()).json();
  const other = await Admin.create({ first_name: "Other", last_name: "Two", email: "other@example.test", password: "test-password", email_verified: true });
  assert.equal((await post("/verify-login", { userId: other.id, login_challenge })).status, 401);
  assert.equal((await post("/verify-login", { userId: admin.id, login_challenge })).status, 200);
  assert.equal((await post("/verify-login", { userId: admin.id, login_challenge })).status, 401);
});
test("repeated password guesses are limited", async () => {
  let last;
  for (let i = 0; i < 11; i++) last = await login("wrong-pass");
  assert.equal(last.status, 429);
});
