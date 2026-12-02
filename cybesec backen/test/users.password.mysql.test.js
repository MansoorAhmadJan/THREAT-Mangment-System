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
const mysql = require("mysql2/promise");
const createAuthMiddleware = require("../middleware/auth");
const { createSessionStore } = require("../sessionStore");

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
  for (const table of ["users", "user_sessions", "auditlogs"]) {
    const definition = schema.match(new RegExp("CREATE TABLE `" + table + "` \\([\\s\\S]+?\\) ENGINE=InnoDB[^;]*;"));
    assert.ok(definition, `Missing schema definition for ${table}`);
    await pool.query(definition[0]);
  }
  return pool;
}

// Set CTMS_PASSWORD_TEST_MYSQLD to an absolute mysqld path to launch a disposable instance.
test("password changes on disposable MySQL", {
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
  const port = await listen(server);
  t.after(() => new Promise(resolve => {
    server.close(resolve);
    server.closeAllConnections();
  }));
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
  const access = async token => (await request("/protected", "GET", undefined, token)).status;
  const auditFor = async id => (await pool.execute(
    "SELECT action, table_name, record_id, description, performed_by FROM auditlogs WHERE record_id = ?", [id]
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
});
