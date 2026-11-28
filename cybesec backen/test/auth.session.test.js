const assert = require("node:assert/strict");
const { randomBytes, randomUUID } = require("node:crypto");
const { test } = require("node:test");
const jwt = require("jsonwebtoken");
const createAuthMiddleware = require("../middleware/auth");

const secret = randomBytes(32);

async function authenticate(middleware, token) {
  const req = { get: () => token && `Bearer ${token}` };
  const res = {
    status(code) { this.code = code; return this; },
    json(body) { return { status: this.code, body }; },
  };
  let user;
  const failure = await middleware(req, res, () => { user = req.user; });
  return failure || user;
}

test("HTTP uses the active session's current role and rejects the same token after revocation", async () => {
  const sessionId = randomUUID();
  const token = jwt.sign({ user_id: 42, role: "Admin" }, secret, { jwtid: sessionId, expiresIn: "5m" });
  const { exp } = jwt.decode(token);
  let session = { role: "Viewer", expiresAt: exp };
  const middleware = createAuthMiddleware({
    async findActiveSession(identity) {
      assert.deepEqual(identity, { userId: 42, sessionId, expiresAt: exp });
      return session;
    },
  }, secret);

  assert.deepEqual(await authenticate(middleware, token), { user_id: 42, role: "Viewer" });
  session = null;
  assert.equal((await authenticate(middleware, token)).status, 401);
});

test("HTTP rejects legacy JWTs before lookup and fails closed if MySQL is unavailable", async () => {
  let lookups = 0;
  const middleware = createAuthMiddleware({
    async findActiveSession() {
      lookups++;
      throw new Error("private database detail");
    },
  }, secret);
  const legacy = jwt.sign({ user_id: 42 }, secret, { expiresIn: "5m" });
  assert.equal((await authenticate(middleware, legacy)).status, 401);
  assert.equal(lookups, 0);

  const token = jwt.sign({ user_id: 42 }, secret, { jwtid: randomUUID(), expiresIn: "5m" });
  assert.deepEqual(await authenticate(middleware, token), {
    status: 503, body: { error: "Unable to validate session" },
  });
  assert.equal(lookups, 1);
});
