const assert = require("node:assert/strict");
const { spawn, execFileSync } = require("node:child_process");
const { randomBytes } = require("node:crypto");
const { once } = require("node:events");
const { mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } = require("node:fs");
const { createServer } = require("node:http");
const { tmpdir } = require("node:os");
const { dirname, isAbsolute, join } = require("node:path");
const { test } = require("node:test");
const { setTimeout: delay } = require("node:timers/promises");
const bcrypt = require("bcrypt");
const express = require("express");
const jwt = require("jsonwebtoken");
const mysql = require("mysql2/promise");
const { Server } = require("socket.io");
const { configureIncidentNotifications, notifyIncidentReaders } = require("../incidentNotifications");
const createAuthMiddleware = require("../middleware/auth");
const { createSessionStore } = require("../sessionStore");

const connect = require(join(dirname(require.resolve("socket.io")), "../client-dist/socket.io.js"));

async function listen(server) {
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  return server.address().port;
}

async function startDatabase(t, mysqld) {
  assert.ok(isAbsolute(mysqld), "Supply the absolute path to the isolated test's mysqld binary");
  const temp = realpathSync(tmpdir());
  const directory = mkdtempSync(join(temp, "ctms-password-mysql-"));
  assert.equal(dirname(realpathSync(directory)), temp);
  const data = join(directory, "data");
  const password = randomBytes(24).toString("hex");
  let instance, exited, admin, pool;
  let verified = false;
  t.after(async () => {
    try {
      await pool?.end();
    } finally {
      if (verified) await admin.query("SHUTDOWN").catch(() => instance.kill());
      else if (instance?.exitCode === null) instance.kill();
      await admin?.end().catch(() => {});
      await exited;
      rmSync(directory, { recursive: true, force: true });
    }
  });

  const probe = createServer();
  const port = await listen(probe);
  await new Promise(resolve => probe.close(resolve));
  const config = ["--no-defaults", `--datadir=${data}`];
  execFileSync(mysqld, [...config, "--initialize-insecure"], { windowsHide: true, timeout: 15000 });
  const init = join(directory, "init.sql");
  writeFileSync(init, `ALTER USER 'root'@'localhost' IDENTIFIED BY '${password}';\n`);
  instance = spawn(mysqld, [
    ...config, "--bind-address=127.0.0.1", `--port=${port}`, "--mysqlx=OFF",
    `--init-file=${init}`, `--log-error=${join(directory, "mysqld.log")}`,
  ], { windowsHide: true, stdio: "ignore" });
  exited = new Promise(resolve => instance.once("close", resolve));
  let startError;
  instance.once("error", error => { startError = error; });
  const options = { host: "127.0.0.1", user: "root", port, password, connectTimeout: 1000 };
  for (let attempt = 0; attempt < 60 && !admin; attempt++) {
    if (startError) throw startError;
    if (instance.exitCode !== null) break;
    try {
      admin = await mysql.createConnection(options);
    } catch {
      await delay(150);
    }
  }
  assert.ok(admin, "The disposable MySQL instance did not start");
  const [[identity]] = await admin.query("SELECT @@datadir AS dataDirectory");
  assert.equal(realpathSync(identity.dataDirectory), realpathSync(data));
  verified = true;
  await admin.query("CREATE DATABASE ctms_password_it");
  pool = mysql.createPool({ ...options, database: "ctms_password_it" });
  const schema = readFileSync(join(__dirname, "../../schema_final.sql"), "utf16le");
  for (const table of ["users", "user_sessions", "auditlogs", "analysts"]) {
    const definition = schema.match(new RegExp("CREATE TABLE `" + table + "` \\([\\s\\S]+?\\) ENGINE=InnoDB[^;]*;"));
    assert.ok(definition, `Missing schema definition for ${table}`);
    await pool.query(definition[0]);
  }
  return pool;
}

// Set CTMS_PASSWORD_TEST_MYSQLD to an absolute mysqld path to launch a disposable instance.
test("user account security on disposable MySQL", {
  skip: !process.env.CTMS_PASSWORD_TEST_MYSQLD,
  timeout: 45000,
}, async t => {
  const pool = await startDatabase(t, process.env.CTMS_PASSWORD_TEST_MYSQLD);
  const secret = randomBytes(32).toString("hex");
  const oldSecret = randomBytes(24).toString("hex");
  const newSecret = randomBytes(24).toString("hex");
  const oldHash = await bcrypt.hash(oldSecret, 4);
  const store = createSessionStore(pool);
  let failAt;
  let beforeCheckout;
  let onAdminLock;
  let afterDeliveryLock;
  const database = {
    execute: pool.execute.bind(pool),
    async getConnection() {
      const pause = beforeCheckout;
      beforeCheckout = undefined;
      await pause?.();
      const connection = await pool.getConnection();
      const execute = connection.execute.bind(connection);
      connection.execute = async (sql, values) => {
        if (failAt && sql.startsWith(failAt)) {
          return connection.query("SIGNAL SQLSTATE '45000' SET MESSAGE_TEXT = 'Injected transaction failure'");
        }
        if (onAdminLock && sql.startsWith("SELECT user_id FROM users FORCE INDEX (PRIMARY)")) {
          return onAdminLock(() => execute(sql, values));
        }
        if (afterDeliveryLock && sql.startsWith("SELECT expires_at AS expiresAt FROM user_sessions")) {
          const rows = await execute(sql, values);
          await afterDeliveryLock();
          return rows;
        }
        return execute(sql, values);
      };
      return connection;
    },
  };
  const configPath = require.resolve("../config/db");
  assert.ok(!require.cache[configPath], "Run without application database configuration");
  const previousSecret = process.env.JWT_SECRET;
  process.env.JWT_SECRET = secret;
  require.cache[configPath] = { exports: { promise: () => database } };
  t.after(() => {
    delete require.cache[configPath];
    if (previousSecret === undefined) delete process.env.JWT_SECRET;
    else process.env.JWT_SECRET = previousSecret;
  });

  const app = express();
  const authenticate = createAuthMiddleware(store, secret);
  app.use(express.json());
  app.use("/auth", require("../routes/auth"));
  app.use("/users", authenticate, require("../routes/users"));
  app.get("/protected", authenticate, (req, res) => res.sendStatus(204));
  const server = createServer(app);
  const io = new Server(server);
  configureIncidentNotifications(io, secret, createSessionStore(database));
  const port = await listen(server);
  t.after(() => io.close());
  const request = (path, method, body, token) => fetch(`http://127.0.0.1:${port}${path}`, {
    method,
    headers: { "Content-Type": "application/json", ...(token && { Authorization: `Bearer ${token}` }) },
    body: body && JSON.stringify(body),
    signal: AbortSignal.timeout(5000),
  });
  const login = (username, password) => request("/auth/login", "POST", { username, password });
  async function tokenFor(username, password = oldSecret) {
    const response = await login(username, password);
    assert.equal(response.status, 200);
    return (await response.json()).token;
  }
  async function createUser(username, role = "Viewer") {
    const [result] = await pool.execute("INSERT INTO users (username, role, password) VALUES (?, ?, ?)",
      [username, role, oldHash]);
    return result.insertId;
  }
  const change = (id, token, currentPassword, password = newSecret) =>
    request(`/users/${id}/password`, "PUT", { password, currentPassword }, token);
  const disable = (id, token) => request(`/users/${id}/disable`, "PUT", undefined, token);
  const remove = (id, token) => request(`/users/${id}`, "DELETE", undefined, token);
  const demote = (id, token) => request(`/users/${id}`, "PUT", { role: "Viewer" }, token);
  const access = async token => (await request("/protected", "GET", undefined, token)).status;
  const auditFor = async id => (await pool.execute(
    "SELECT action, table_name, record_id, description, performed_by FROM auditlogs WHERE record_id = ? ORDER BY log_id", [id]
  ))[0];
  const adminId = await createUser("fixture-admin", "Admin");
  const adminToken = await tokenFor("fixture-admin");

  await t.test("an admin reset revokes every target session and retains the admin session", async () => {
    const id = await createUser("fixture-target");
    const first = await tokenFor("fixture-target");
    const second = await tokenFor("fixture-target");
    await pool.execute(
      "INSERT INTO user_sessions (session_hash, user_id, expires_at) VALUES (?, ?, UNIX_TIMESTAMP() - 1)",
      [randomBytes(32), id]
    );
    const result = await change(id, adminToken);
    assert.equal(result.status, 200);
    assert.deepEqual(await result.json(), { message: "Password changed" });
    assert.deepEqual(await Promise.all([access(first), access(second), access(adminToken)]), [401, 401, 204]);
    const [remaining] = await pool.execute("SELECT session_hash FROM user_sessions WHERE user_id = ?", [id]);
    assert.deepEqual(remaining, []);
    assert.equal((await login("fixture-target", oldSecret)).status, 401);
    assert.equal(await access(await tokenFor("fixture-target", newSecret)), 204);
    assert.deepEqual(await auditFor(id), [{
      action: "UPDATE", table_name: "Users", record_id: id, description: "Password changed", performed_by: adminId,
    }]);
  });

  await t.test("self-service requires the correct current password and rejects changes to other users", async () => {
    const id = await createUser("fixture-self");
    const token = await tokenFor("fixture-self");
    const second = await tokenFor("fixture-self");
    assert.equal((await change(adminId, token, oldSecret)).status, 403);
    assert.deepEqual(await auditFor(adminId), []);
    for (const supplied of [undefined, "", [oldSecret]]) {
      const response = await change(id, token, supplied);
      assert.equal(response.status, 400);
      assert.deepEqual(await response.json(), { error: "Current password is required" });
    }
    const wrong = await change(id, token, "incorrect-fixture-password");
    assert.equal(wrong.status, 400);
    assert.deepEqual(await wrong.json(), { error: "Current password is incorrect" });
    const [[user]] = await pool.execute("SELECT password FROM users WHERE user_id = ?", [id]);
    assert.equal(user.password, oldHash);
    assert.deepEqual(await auditFor(id), []);
    assert.deepEqual(await Promise.all([access(token), access(second)]), [204, 204]);

    assert.equal((await change(id, token, oldSecret)).status, 200);
    assert.deepEqual(await Promise.all([access(token), access(second)]), [401, 401]);
    assert.equal((await login("fixture-self", oldSecret)).status, 401);
    assert.equal(await access(await tokenFor("fixture-self", newSecret)), 204);
    assert.deepEqual(await auditFor(id), [{
      action: "UPDATE", table_name: "Users", record_id: id, description: "Password changed", performed_by: id,
    }]);
  });

  await t.test("admins changing their own password also must verify it", async () => {
    const id = await createUser("fixture-self-admin", "Admin");
    const token = await tokenFor("fixture-self-admin");
    assert.equal((await change(id, token)).status, 400);
    assert.equal((await change(`0${id}`, token)).status, 400);
    assert.equal(await access(token), 204);
    assert.deepEqual(await auditFor(id), []);
    assert.equal((await change(id, token, oldSecret)).status, 200);
    assert.equal(await access(token), 401);
  });

  await t.test("a concurrent admin reset invalidates an already verified password snapshot", async () => {
    const id = await createUser("fixture-concurrent");
    const token = await tokenFor("fixture-concurrent");
    const verified = Promise.withResolvers();
    const resume = Promise.withResolvers();
    beforeCheckout = () => {
      verified.resolve();
      return resume.promise;
    };
    const selfChange = change(id, token, oldSecret, randomBytes(24).toString("hex"));
    try {
      await Promise.race([
        verified.promise,
        selfChange.then(() => assert.fail("Self-service change completed before checkout")),
      ]);
      assert.equal((await change(id, adminToken)).status, 200);
    } finally {
      beforeCheckout = undefined;
      resume.resolve();
    }
    assert.equal((await selfChange).status, 409);
    assert.equal(await access(token), 401);
    assert.equal(await access(await tokenFor("fixture-concurrent", newSecret)), 204);
    assert.deepEqual((await auditFor(id)).map(row => row.performed_by), [adminId]);
  });

  await t.test("a missing target returns 404 without an audit entry", async () => {
    const missingId = 2147483647;
    assert.equal((await change(missingId, adminToken)).status, 404);
    assert.deepEqual(await auditFor(missingId), []);
  });

  for (const [flow, self] of [["admin reset", false], ["self-service", true]]) {
    for (const [label, statement] of [["session delete", "DELETE FROM user_sessions"], ["audit insert", "INSERT INTO auditlogs"]]) {
      await t.test(`${flow} rolls back the password and preserves all sessions when ${label} fails`, async () => {
        const username = `fixture-${flow.replace(" ", "-")}-${label.replace(" ", "-")}`;
        const id = await createUser(username);
        const first = await tokenFor(username);
        const second = await tokenFor(username);
        failAt = statement;
        try {
          const response = await change(id, self ? first : adminToken, self ? oldSecret : undefined);
          assert.equal(response.status, 500);
          assert.deepEqual(await response.json(), { error: "Unable to change password" });
        } finally {
          failAt = undefined;
        }
        const [[user]] = await pool.execute("SELECT password FROM users WHERE user_id = ?", [id]);
        assert.equal(user.password, oldHash);
        assert.deepEqual(await Promise.all([access(first), access(second)]), [204, 204]);
        assert.deepEqual(await auditFor(id), []);
      });
    }
  }

  await t.test("only an admin can disable an account and invalid or missing targets are rejected", async () => {
    const id = await createUser("fixture-disable-permissions");
    const token = await tokenFor("fixture-disable-permissions");
    assert.equal((await disable(id)).status, 401);
    assert.equal((await disable(id, token)).status, 403);
    assert.equal((await disable("invalid", adminToken)).status, 400);
    assert.equal((await disable(2147483647, adminToken)).status, 404);
    assert.equal(await access(token), 204);
    assert.deepEqual(await auditFor(id), []);
    assert.deepEqual(await auditFor(2147483647), []);
  });

  await t.test("disabling revokes sessions, blocks login, and retains the account and its history", async () => {
    const username = "fixture-disable-history";
    const id = await createUser(username, "Analyst");
    const first = await tokenFor(username);
    const second = await tokenFor(username);
    const [analyst] = await pool.execute("INSERT INTO analysts (user_id, name) VALUES (?, ?)", [id, username]);
    await pool.execute(
      "INSERT INTO auditlogs (action, table_name, record_id, description, performed_by) VALUES (?,?,?,?,?)",
      ["UPDATE", "Users", id, "Historical fixture entry", id]
    );

    const response = await disable(id, adminToken);
    assert.equal(response.status, 200);
    assert.deepEqual(await response.json(), { message: "User disabled" });
    const [[account]] = await pool.execute(
      "SELECT username, role, password, disabled_at, TIMESTAMPDIFF(SECOND, disabled_at, UTC_TIMESTAMP(6)) AS age FROM users WHERE user_id = ?",
      [id]
    );
    assert.equal(account.username, username);
    assert.equal(account.role, "Analyst");
    assert.equal(account.password, oldHash);
    assert.ok(account.disabled_at && account.age >= 0 && account.age < 30);
    assert.deepEqual(await Promise.all([access(first), access(second), access(adminToken)]), [401, 401, 204]);
    const denied = await login(username, oldSecret);
    assert.equal(denied.status, 401);
    assert.deepEqual(await denied.json(), { error: "Wrong username or password" });
    const [sessions] = await pool.execute("SELECT session_hash FROM user_sessions WHERE user_id = ?", [id]);
    assert.deepEqual(sessions, []);
    const [[linkedAnalyst]] = await pool.execute("SELECT user_id FROM analysts WHERE analyst_id = ?", [analyst.insertId]);
    assert.equal(linkedAnalyst.user_id, id);

    assert.equal((await disable(id, adminToken)).status, 200);
    const [[afterRetry]] = await pool.execute("SELECT disabled_at FROM users WHERE user_id = ?", [id]);
    assert.deepEqual(afterRetry.disabled_at, account.disabled_at);
    assert.deepEqual(await auditFor(id), [
      { action: "UPDATE", table_name: "Users", record_id: id, description: "Historical fixture entry", performed_by: id },
      { action: "UPDATE", table_name: "Users", record_id: id, description: "User disabled", performed_by: adminId },
    ]);
    const roster = await request("/users", "GET", undefined, adminToken);
    assert.equal(roster.status, 200);
    const listed = (await roster.json()).find(user => user.user_id === id);
    assert.equal(listed.disabled_at, account.disabled_at.toISOString());
  });

  await t.test("a login that read the password before disabling cannot create a session after disabling", async () => {
    const username = "fixture-disable-login-race";
    const id = await createUser(username);
    const verified = Promise.withResolvers();
    const resume = Promise.withResolvers();
    beforeCheckout = () => {
      verified.resolve();
      return resume.promise;
    };
    const pending = login(username, oldSecret);
    try {
      await Promise.race([
        verified.promise,
        pending.then(() => assert.fail("Login completed before checkout")),
      ]);
      assert.equal((await disable(id, adminToken)).status, 200);
    } finally {
      beforeCheckout = undefined;
      resume.resolve();
    }
    assert.equal((await pending).status, 401);
    const [sessions] = await pool.execute("SELECT session_hash FROM user_sessions WHERE user_id = ?", [id]);
    assert.deepEqual(sessions, []);
  });

  for (const [label, statement] of [["session delete", "DELETE FROM user_sessions"], ["audit insert", "INSERT INTO auditlogs"]]) {
    await t.test(`disabling rolls back the account status and preserves sessions when ${label} fails`, async () => {
      const username = `fixture-disable-${label.replace(" ", "-")}`;
      const id = await createUser(username);
      const token = await tokenFor(username);
      failAt = statement;
      try {
        const response = await disable(id, adminToken);
        assert.equal(response.status, 500);
        assert.deepEqual(await response.json(), { error: "Unable to disable user" });
      } finally {
        failAt = undefined;
      }
      const [[account]] = await pool.execute("SELECT disabled_at FROM users WHERE user_id = ?", [id]);
      assert.equal(account.disabled_at, null);
      assert.equal(await access(token), 204);
      assert.deepEqual(await auditFor(id), []);
    });
  }

  await t.test("partial user updates keep omitted fields and reject invalid role values", async () => {
    const username = "fixture-partial-role";
    const email = "partial@example.invalid";
    const id = await createUser(username, "Analyst");
    const update = body => request(`/users/${id}`, "PUT", body, adminToken);
    const profile = async () => (await pool.execute(
      "SELECT username, email, role FROM users WHERE user_id = ?", [id]
    ))[0][0];

    assert.equal((await update({ email })).status, 200);
    assert.deepEqual(await profile(), { username, email, role: "Analyst" });
    assert.equal((await update({ role: "Viewer" })).status, 200);
    assert.deepEqual(await profile(), { username, email, role: "Viewer" });

    const priorAudit = await auditFor(id);
    for (const role of [null, "", "admin", "Admin ", "Other", ["Admin"], { role: "Admin" }]) {
      assert.equal((await update({ role })).status, 400);
    }
    assert.deepEqual(await profile(), { username, email, role: "Viewer" });
    assert.deepEqual(await auditFor(id), priorAudit);
  });

  await t.test("legacy invalid account roles block login and already issued HTTP sessions", async () => {
    for (const [label, role] of [["missing", null], ["invalid", "admin"]]) {
      const username = `fixture-role-${label}`;
      const id = await createUser(username, "Viewer");
      const token = await tokenFor(username);
      assert.equal(await access(token), 204);
      // Model an account row created outside current API validation.
      await pool.execute("UPDATE users SET role = ? WHERE user_id = ?", [role, id]);
      assert.equal(await access(token), 401);
      const response = await login(username, oldSecret);
      assert.equal(response.status, 401);
      assert.deepEqual(await response.json(), { error: "Wrong username or password" });
      const [[{ count }]] = await pool.execute("SELECT COUNT(*) AS count FROM user_sessions WHERE user_id = ?", [id]);
      assert.equal(count, 1);
    }
  });

  const lastAdminError = { error: "Cannot remove the last active administrator" };
  const activeAdmins = async () => (await pool.query(
    "SELECT user_id FROM users WHERE disabled_at IS NULL AND CAST(role AS BINARY) = 'Admin' ORDER BY user_id"
  ))[0].map(row => row.user_id);

  await t.test("disabling, deleting, and demoting the last active administrator all return 409", async () => {
    const [[other]] = await pool.execute("SELECT user_id FROM users WHERE username = 'fixture-self-admin'");
    assert.equal((await demote(other.user_id, adminToken)).status, 200);
    await createUser("fixture-lowercase-admin-role", "admin");
    const priorAudit = await auditFor(adminId);

    for (const operation of [disable, remove, demote]) {
      const response = await operation(adminId, adminToken);
      assert.equal(response.status, 409);
      assert.deepEqual(await response.json(), lastAdminError);
    }
    assert.deepEqual(await activeAdmins(), [adminId]);
    assert.equal(await access(adminToken), 204);
    assert.deepEqual(await auditFor(adminId), priorAudit);

    const edit = await request(`/users/${adminId}`, "PUT", { email: "admin@example.invalid" }, adminToken);
    assert.equal(edit.status, 200);
    const [[profile]] = await pool.execute("SELECT username, role, email FROM users WHERE user_id = ?", [adminId]);
    assert.deepEqual(profile, { username: "fixture-admin", role: "Admin", email: "admin@example.invalid" });
  });

  for (const [firstAction, secondAction, first, second] of [
    ["disable", "demote", disable, demote],
    ["demote", "delete", demote, remove],
    ["delete", "disable", remove, disable],
  ]) {
    await t.test(`concurrent ${firstAction} and ${secondAction} leave one active administrator`, async () => {
      const username = `fixture-admin-race-${firstAction}`;
      const targetId = await createUser(username, "Admin");
      const otherToken = await tokenFor(username);
      const priorAudit = await auditFor(adminId);
      assert.deepEqual(await activeAdmins(), [adminId, targetId]);

      const firstLocked = Promise.withResolvers();
      const secondStarted = Promise.withResolvers();
      const release = Promise.withResolvers();
      let attempts = 0;
      onAdminLock = async execute => {
        const query = execute();
        if (++attempts === 1) {
          const rows = await query;
          firstLocked.resolve();
          await release.promise;
          return rows;
        }
        secondStarted.resolve();
        return query;
      };

      const firstRequest = first(targetId, adminToken);
      let secondRequest;
      try {
        await Promise.race([
          firstLocked.promise,
          firstRequest.then(() => assert.fail("First request completed before locking the administrator rows")),
        ]);
        secondRequest = second(adminId, otherToken);
        await Promise.race([
          secondStarted.promise,
          secondRequest.then(() => assert.fail("Second request completed without waiting for the administrator lock")),
        ]);
      } finally {
        release.resolve();
        onAdminLock = undefined;
      }
      const [accepted, refused] = await Promise.all([firstRequest, secondRequest]);
      assert.equal(accepted.status, 200);
      assert.equal(refused.status, 409);
      assert.deepEqual(await refused.json(), lastAdminError);
      assert.deepEqual(await activeAdmins(), [adminId]);
      assert.equal(await access(adminToken), 204);
      assert.deepEqual(await auditFor(adminId), priorAudit);
      const [audit] = await auditFor(targetId);
      assert.equal(audit.performed_by, adminId);
      assert.equal(audit.action, firstAction === "delete" ? "DELETE" : "UPDATE");
    });
  }

  for (const [action, operation] of [["delete", remove], ["role update", demote]]) {
    await t.test(`a failed audit insert rolls back a ${action}`, async () => {
      const username = `fixture-admin-audit-${action.replace(" ", "-")}`;
      const id = await createUser(username, "Admin");
      const token = await tokenFor(username);
      failAt = "INSERT INTO auditlogs";
      try {
        assert.equal((await operation(id, adminToken)).status, 500);
      } finally {
        failAt = undefined;
      }
      assert.ok((await activeAdmins()).includes(id));
      assert.equal(await access(token), 204);
      assert.deepEqual(await auditFor(id), []);
      assert.equal((await demote(id, adminToken)).status, 200);
    });
  }

  await t.test("an administrator can delete their own unreferenced account when another admin remains", async () => {
    const username = "fixture-admin-self-delete";
    const id = await createUser(username, "Admin");
    const token = await tokenFor(username);
    assert.equal((await remove(id, token)).status, 200);
    assert.deepEqual(await activeAdmins(), [adminId]);
    assert.equal(await access(token), 401);
    assert.deepEqual(await auditFor(id), [{
      action: "DELETE", table_name: "Users", record_id: id,
      description: "User deleted their own account", performed_by: null,
    }]);
  });

  await t.test("Socket.IO delivery is ordered with session revocation on real MySQL locks", async suite => {
    async function connectReader(testContext, token) {
      const socket = connect(`http://127.0.0.1:${port}`, {
        auth: { token }, transports: ["websocket"], reconnection: false, autoConnect: false, timeout: 2000,
      });
      testContext.after(() => socket.disconnect());
      const connected = new Promise((resolve, reject) => {
        socket.once("connect", resolve);
        socket.once("connect_error", reject);
      });
      socket.connect();
      await connected;
      return socket;
    }

    async function waitForRowLock(table) {
      const deadline = Date.now() + 2500;
      while (Date.now() < deadline) {
        const [waits] = await pool.execute(
          `SELECT 1 FROM performance_schema.data_lock_waits w
           JOIN performance_schema.data_locks l
             ON l.ENGINE = w.ENGINE AND l.ENGINE_LOCK_ID = w.REQUESTING_ENGINE_LOCK_ID
           WHERE l.OBJECT_SCHEMA = DATABASE() AND l.OBJECT_NAME = ?`,
          [table]
        );
        if (waits.length) return;
        await delay(15);
      }
      assert.fail(`Expected a real MySQL row-lock wait on ${table}`);
    }

    const send = id => notifyIncidentReaders(io, "incident_updated", { id });

    for (const [action, blockedTable] of [["logout", "user_sessions"], ["disable", "users"]]) {
      await suite.test(`dispatch holds locks until enqueue when it wins against ${action}`, async caseTest => {
        const username = `fixture-socket-dispatch-${action}`;
        const id = await createUser(username);
        const token = await tokenFor(username);
        const socket = await connectReader(caseTest, token);
        const delivered = once(socket, "incident_updated");
        const locked = Promise.withResolvers();
        const resume = Promise.withResolvers();
        afterDeliveryLock = () => {
          locked.resolve();
          return resume.promise;
        };

        const dispatch = send(1);
        let revoke;
        try {
          await Promise.race([
            locked.promise,
            dispatch.then(() => assert.fail("Dispatch completed before taking the session lock")),
          ]);
          revoke = action === "logout" ? request("/auth/logout", "POST", undefined, token) : disable(id, adminToken);
          await waitForRowLock(blockedTable);
        } finally {
          afterDeliveryLock = undefined;
          resume.resolve();
          await Promise.all([dispatch, revoke]);
        }
        assert.deepEqual(await delivered, [{ id: 1 }]);
        assert.equal((await revoke).status, action === "logout" ? 204 : 200);
        assert.equal(await access(token), 401);

        const subsequent = [];
        socket.onAny(event => subsequent.push(event));
        const disconnected = once(socket, "disconnect");
        await send(2);
        const [reason] = await disconnected;
        assert.equal(reason, "io server disconnect");
        assert.deepEqual(subsequent, []);
      });

      await suite.test(`dispatch skips notifications when ${action} holds the lock first`, async caseTest => {
        const username = `fixture-socket-revoke-${action}`;
        const userId = await createUser(username);
        const token = await tokenFor(username);
        const socket = await connectReader(caseTest, token);
        const received = [];
        socket.onAny(event => received.push(event));
        const disconnected = once(socket, "disconnect");
        const connection = await pool.getConnection();
        const transactionalStore = createSessionStore(connection);
        let dispatch;
        try {
          await connection.beginTransaction();
          if (action === "logout") {
            assert.equal(await transactionalStore.revokeSession({ userId, sessionId: jwt.decode(token).jti }), true);
          } else {
            await connection.execute("UPDATE users SET disabled_at = UTC_TIMESTAMP(6) WHERE user_id = ?", [userId]);
            assert.equal(await transactionalStore.revokeUserSessions(userId), 1);
          }
          dispatch = send(3);
          await waitForRowLock(blockedTable);
          await connection.commit();
        } finally {
          await connection.rollback();
          connection.release();
          await dispatch;
        }
        const [reason] = await disconnected;
        assert.equal(reason, "io server disconnect");
        assert.deepEqual(received, []);
        assert.equal(await access(token), 401);
      });
    }
  });
});
