const assert = require("node:assert/strict");
const { randomBytes, randomUUID } = require("node:crypto");
const { once } = require("node:events");
const { readFileSync } = require("node:fs");
const http = require("node:http");
const { dirname, join } = require("node:path");
const { test } = require("node:test");
const { runInNewContext } = require("node:vm");
const jwt = require("jsonwebtoken");
const { Server } = require("socket.io");
const cors = require("cors");
const express = require("express");
const frontendAccess = require("../config/frontendAccess");
const { configureIncidentNotifications, notifyIncidentReaders } = require("../incidentNotifications");

// Use the same client bundle served to the browser, with Node's WebSocket.
const connect = require(join(dirname(require.resolve("socket.io")), "../client-dist/socket.io.js"));
const testSecret = randomBytes(32);
const sessions = new Map();

function tokenFor(role, options = { expiresIn: "5m" }, userId = 1) {
  const sessionId = randomUUID();
  const token = jwt.sign({ user_id: userId, role }, testSecret, { jwtid: sessionId, ...options });
  sessions.set(sessionId, { userId, role, expiresAt: jwt.decode(token).exp });
  return token;
}

async function startFixture(t, secret = testSecret, access = frontendAccess()) {
  const app = express();
  app.use(cors(access.cors));
  const server = http.createServer(app);
  const io = new Server(server, access);
  const clients = [];
  const store = {
    async findActiveSession({ sessionId, userId }) {
      const session = sessions.get(sessionId);
      return session?.userId === userId ? session : null;
    },
    async withLockedActiveSession(identity, enqueue) {
      enqueue(await this.findActiveSession(identity));
    },
  };
  configureIncidentNotifications(io, secret, store);
  t.after(async () => {
    clients.forEach(socket => socket.disconnect());
    await io.close();
  });
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  const url = "http://127.0.0.1:" + server.address().port;
  return {
    io,
    store,
    url,
    client(auth) {
      const socket = connect(url, {
        auth, autoConnect: false, forceNew: true, reconnection: false, timeout: 2000,
        transports: ["websocket"],
      });
      clients.push(socket);
      return socket;
    },
  };
}

test("frontend origins default to local previews and reject invalid allowlist entries", () => {
  assert.deepEqual(frontendAccess().cors.origin, ["http://localhost:5500", "http://127.0.0.1:5500"]);
  for (const invalid of ["", "*", "null", "https://ctms.example.org/path", "https://user@ctms.example.org", "https://ctms.example.org?"]) {
    assert.throws(() => frontendAccess(invalid), /CTMS_FRONTEND_ORIGINS/);
  }
});

test("hosted origins govern HTTP preflights and Socket.IO upgrades", { timeout: 5000 }, async t => {
  const allowed = "https://ctms.example.org";
  const denied = "http://localhost:5500";
  const { client, url } = await startFixture(t, testSecret, frontendAccess(allowed + ", https://staging.example.org"));
  const preflight = origin => fetch(url + "/api/incidents", {
    method: "OPTIONS",
    headers: { Origin: origin, "Access-Control-Request-Method": "GET", "Access-Control-Request-Headers": "Authorization" },
  });
  const accepted = await preflight(allowed);
  assert.equal(accepted.status, 204);
  assert.equal(accepted.headers.get("access-control-allow-origin"), allowed);
  assert.match(accepted.headers.get("access-control-allow-headers"), /\bAuthorization\b/);
  assert.equal((await preflight(denied)).headers.get("access-control-allow-origin"), null);

  const upgrade = origin => new Promise((resolve, reject) => {
    http.get(url + "/socket.io/?EIO=4&transport=websocket", { headers: {
      Origin: origin, Connection: "Upgrade", Upgrade: "websocket",
      "Sec-WebSocket-Key": randomBytes(16).toString("base64"), "Sec-WebSocket-Version": "13",
    } }).on("upgrade", (response, socket) => {
      socket.destroy();
      resolve({ status: response.statusCode });
    }).on("response", response => {
      let body = "";
      response.setEncoding("utf8");
      response.on("data", chunk => { body += chunk; });
      response.on("end", () => resolve({ status: response.statusCode, body }));
    }).on("error", reject);
  });
  assert.deepEqual(await upgrade(allowed), { status: 101 });
  assert.deepEqual(await upgrade(denied), { status: 400, body: "Forbidden" });
  const polling = await fetch(url + "/socket.io/?EIO=4&transport=polling", { headers: { Origin: denied } });
  assert.equal(polling.status, 403);
  assert.equal(await connectResult(client({ token: tokenFor("Viewer") })), null);
  assert.equal(await connectResult(client({})), "Unauthorized");
});

function connectResult(socket) {
  return new Promise(resolve => {
    socket.once("connect", () => resolve(null));
    socket.once("connect_error", error => resolve(error.message));
    socket.connect();
  });
}

test("incident sockets reject missing, malformed, expired, and unauthorized credentials", { timeout: 5000 }, async t => {
  const { io, client } = await startFixture(t);
  const rejected = [
    [undefined, "Unauthorized"],
    [{ token: ["fixture"] }, "Unauthorized"],
    [{ token: "invalid-fixture-token" }, "Unauthorized"],
    [{ token: jwt.sign({ user_id: 1, role: "Admin" }, randomBytes(32), { expiresIn: "5m" }) }, "Unauthorized"],
    [{ token: tokenFor("Admin", { expiresIn: -1 }) }, "Unauthorized"],
    [{ token: tokenFor("Admin", {}) }, "Unauthorized"],
    [{ token: tokenFor("Admin", { expiresIn: "5m", algorithm: "HS384" }) }, "Unauthorized"],
    [{ token: tokenFor("Admin", { expiresIn: "5m" }, "1") }, "Unauthorized"],
    [{ token: tokenFor("Admin", { expiresIn: "5m" }, 0) }, "Unauthorized"],
    ...[null, undefined, "", "admin", "Admin ", "Other", ["Admin"]].map(role => {
      const token = tokenFor("Admin");
      sessions.get(jwt.decode(token).jti).role = role;
      return [{ token }, "Unauthorized"];
    }),
  ];
  await Promise.all(rejected.map(async ([auth, message]) => {
    const socket = client(auth);
    assert.equal(await connectResult(socket), message);
    assert.equal(socket.connected, false);
  }));
  assert.equal(io.of("/").sockets.size, 0);
});

test("incident sockets fail closed without a configured signing key", { timeout: 5000 }, async t => {
  const { io, client } = await startFixture(t, "");
  assert.equal(await connectResult(client({ token: tokenFor("Admin") })), "Unauthorized");
  assert.equal(io.of("/").sockets.size, 0);
});

test("both synthetic notifications reach all CTMS reader roles and stay in the readers room", { timeout: 5000 }, async t => {
  const { io, client } = await startFixture(t);
  const readers = ["Admin", "Analyst", "Viewer"].map(role => {
    const token = tokenFor("Admin");
    sessions.get(jwt.decode(token).jti).role = role;
    return client({ token });
  });
  const nonMember = client({ token: tokenFor("Admin") });
  assert.deepEqual(await Promise.all([...readers, nonMember].map(connectResult)), [null, null, null, null]);
  const serverSocket = io.of("/").sockets.get(nonMember.id);
  await serverSocket.leave("incident-readers");

  const created = { id: 1, threat: "Fixture threat", system: "Fixture system", severity: "Low", status: "Open" };
  const updated = { id: 1, status: "Resolved" };
  const readerEvents = readers.map(socket => {
    const events = [];
    socket.onAny(event => events.push(event));
    return events;
  });
  const received = readers.map(socket => Promise.all([
    new Promise(resolve => socket.once("new_incident", resolve)),
    new Promise(resolve => socket.once("incident_updated", resolve)),
  ]));
  const otherEvents = [];
  nonMember.onAny(event => otherEvents.push(event));
  const flushed = new Promise(resolve => nonMember.once("fixture_barrier", resolve));
  await Promise.all([
    notifyIncidentReaders(io, "new_incident", created),
    notifyIncidentReaders(io, "incident_updated", updated),
  ]);
  serverSocket.emit("fixture_barrier");
  await flushed;
  assert.deepEqual(otherEvents, ["fixture_barrier"]);
  assert.deepEqual(await Promise.all(received), readers.map(() => [created, updated]));
  assert.deepEqual(readerEvents, readers.map(() => ["new_incident", "incident_updated"]));
});

test("dispatch skips an expired reader before its disconnect timer runs", { timeout: 5000 }, async t => {
  const { io, client } = await startFixture(t);
  const expired = client({ token: tokenFor("Viewer", { expiresIn: "1m" }) });
  const current = client({ token: tokenFor("Analyst") });
  assert.deepEqual(await Promise.all([expired, current].map(connectResult)), [null, null]);

  const namespace = io.of("/");
  const expiredSocket = namespace.sockets.get(expired.id);
  const dispatchTime = expiredSocket.data.expiresAt + 1;
  assert.ok(dispatchTime < namespace.sockets.get(current.id).data.expiresAt);
  const expiredEvents = [];
  expired.onAny(event => expiredEvents.push(event));
  const flushed = new Promise(resolve => expired.once("fixture_barrier", resolve));
  const received = new Promise(resolve => current.once("incident_updated", resolve));
  const update = { id: 1, status: "Resolved" };

  // Move only the wall clock. The real disconnect timer has not had time to fire.
  const clock = t.mock.method(Date, "now", () => dispatchTime);
  try {
    assert.equal(expiredSocket.connected, true);
    assert.equal(expiredSocket.rooms.has("incident-readers"), true);
    await notifyIncidentReaders(io, "incident_updated", update);
  } finally {
    clock.mock.restore();
  }
  expiredSocket.emit("fixture_barrier");

  await flushed;
  assert.deepEqual(expiredEvents, ["fixture_barrier"]);
  assert.deepEqual(await received, update);
  assert.equal(expiredSocket.connected, true);
});

test("an already-connected reader is disconnected when its JWT expires", { timeout: 8000 }, async t => {
  const { io, client } = await startFixture(t);
  const socket = client({ token: tokenFor("Viewer", { expiresIn: 3 }) });
  const disconnected = new Promise(resolve => socket.once("disconnect", resolve));
  assert.equal(await connectResult(socket), null);
  assert.equal(await disconnected, "io server disconnect");
  assert.equal(io.of("/").sockets.size, 0);
});

test("a revoked session cannot receive incident notifications or reconnect", { timeout: 5000 }, async t => {
  const { io, client } = await startFixture(t);
  const token = tokenFor("Viewer");
  const socket = client({ token });
  assert.equal(await connectResult(socket), null);
  const received = [];
  socket.onAny(event => received.push(event));
  const disconnected = new Promise(resolve => socket.once("disconnect", resolve));

  sessions.delete(jwt.decode(token).jti);
  await notifyIncidentReaders(io, "incident_updated", { id: 1, status: "Resolved" });
  assert.equal(await disconnected, "io server disconnect");
  assert.deepEqual(received, []);
  assert.equal(await connectResult(client({ token })), "Unauthorized");
});

test("a connection loses incident access when its current account role becomes invalid", { timeout: 5000 }, async t => {
  const { io, client } = await startFixture(t);
  const token = tokenFor("Viewer");
  const socket = client({ token });
  assert.equal(await connectResult(socket), null);
  const received = [];
  socket.onAny(event => received.push(event));
  const disconnected = once(socket, "disconnect");

  sessions.get(jwt.decode(token).jti).role = null;
  await notifyIncidentReaders(io, "incident_updated", { id: 1, status: "Resolved" });
  const [reason] = await disconnected;
  assert.equal(reason, "io server disconnect");
  assert.deepEqual(received, []);
  assert.equal(await connectResult(client({ token })), "Unauthorized");
});

test("a database failure skips this notification and allows the next authorization check", { timeout: 5000 }, async t => {
  const { io, client, store } = await startFixture(t);
  const socket = client({ token: tokenFor("Viewer") });
  assert.equal(await connectResult(socket), null);
  const received = [];
  socket.onAny(event => received.push(event));

  const broken = t.mock.method(store, "withLockedActiveSession", async () => {
    throw new Error("Fixture database unavailable");
  });
  await notifyIncidentReaders(io, "incident_updated", { id: 1 });
  broken.mock.restore();

  const next = once(socket, "incident_updated");
  await notifyIncidentReaders(io, "incident_updated", { id: 2 });
  assert.deepEqual(await next, [{ id: 2 }]);
  assert.deepEqual(received, ["incident_updated"]);
});

test("frontend supplies the current JWT through Socket.IO auth and preserves incident refresh", () => {
  const source = readFileSync(join(__dirname, "../../frontend/js/app.js"), "utf8");
  const start = source.indexOf("(function initSocket()");
  const end = source.indexOf("/* ── USER ROLES", start);
  assert.ok(start >= 0 && end > start);
  let session = '{"token":"first-fixture-token"}';
  let connection;
  let refreshes = 0;
  let clientScript;
  const handlers = new Map();
  const toasts = [];
  const uiEvents = [];
  runInNewContext(source.slice(start, end), {
    logoutPending: false,
    incidentSocket: null,
    window: { socVendor: { socketOrigin: "https://events.ctms.example.org" } },
    CustomEvent,
    document: {
      createElement: () => ({}),
      head: { appendChild(script) { clientScript = script.src; script.onload(); } },
      dispatchEvent: event => uiEvents.push(event),
    },
    localStorage: { getItem: () => session },
    io: (url, options) => {
      connection = { url, options };
      return { on: (name, handler) => handlers.set(name, handler) };
    },
    showToast: (...args) => toasts.push(args),
    load: () => { refreshes++; },
  });
  assert.equal(clientScript, "https://events.ctms.example.org/socket.io/socket.io.js");
  assert.equal(connection.url, "https://events.ctms.example.org");
  assert.equal(Object.hasOwn(connection.options, "query"), false);
  const handshakeToken = () => {
    let token;
    connection.options.auth(auth => { token = auth.token; });
    return token;
  };
  assert.equal(handshakeToken(), "first-fixture-token");
  session = '{"token":"next-fixture-token"}';
  assert.equal(handshakeToken(), "next-fixture-token");
  session = "{";
  assert.equal(handshakeToken(), undefined);
  handlers.get("connect")();
  handlers.get("new_incident")({ threat: "Fixture threat", system: "Fixture system", severity: "Low" });
  handlers.get("incident_updated")({});
  handlers.get("disconnect")();
  assert.deepEqual(toasts, [["🟡 New incident: Fixture threat on Fixture system", "warning"]]);
  assert.equal(refreshes, 2);
  assert.deepEqual(uiEvents.map(event => [event.type, event.detail.event ?? event.detail]), [
    ["ctms:incident-connection", true],
    ["ctms:incident-activity", "new_incident"],
    ["ctms:incident-activity", "incident_updated"],
    ["ctms:incident-connection", false],
  ]);
});
