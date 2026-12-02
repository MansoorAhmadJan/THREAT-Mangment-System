const assert = require("node:assert/strict");
const { spawnSync } = require("node:child_process");
const { randomBytes } = require("node:crypto");
const { existsSync, readFileSync } = require("node:fs");
const { dirname, isAbsolute, join, resolve } = require("node:path");
const { startDisposableMysql } = require("./fixtures/disposableMysql");

const repo = resolve(__dirname, "../..");
const freshSchema = "ctms_audit_it_fresh";
const upgradeSchema = "ctms_audit_it_upgrade";
const testUser = "ctms_test_import";
const patchFixture = { port: 3307, serverUuid: "f54d7901-e572-11f1-bc8c-c018033e952e" };

function fixtureEnvironment() {
  const env = { ...process.env };
  for (const key of Object.keys(env)) {
    if (/^(DB_|MYSQL_|CTMS_MYSQL_IT)|^(NODE_OPTIONS|JWT_SECRET)$/i.test(key)) delete env[key];
  }
  return env;
}

function runSql(mysql, { directory, options }, schema, sql) {
  const result = spawnSync(mysql, [
    "--no-defaults", "--protocol=TCP",
    `--host=${options.host}`, `--port=${options.port}`, "--user=root", schema,
  ], {
    input: sql, encoding: "utf8", timeout: 15000, windowsHide: true,
    env: {
      ...fixtureEnvironment(),
      MYSQL_PWD: options.password,
      MYSQL_TEST_LOGIN_FILE: join(directory, "unused-login.cnf"),
    },
  });
  if (result.error) throw result.error;
  assert.equal(result.status, 0, result.stderr);
}

async function provisionPatchSchemas(mysql, instance, password) {
  const { admin } = instance;
  const schema = readFileSync(join(repo, "schema_final.sql"), "utf16le").replace(/^\uFEFF/, "");
  // Reconstruct the pre-002 test schema from the current dump, then apply the real migrations.
  const before002 = schema
    .replace(/^[ \t]*`disabled_at` datetime\(6\) DEFAULT NULL,\r?\n/m, "")
    .replace(/^DROP TABLE IF EXISTS `user_sessions`;\r?\nCREATE TABLE `user_sessions` \([\s\S]+?^\) ENGINE=InnoDB;\r?\n/m, "");
  assert.match(schema, /`disabled_at` datetime\(6\)/);
  assert.match(schema, /CREATE TABLE `user_sessions`/);
  assert.doesNotMatch(before002, /`disabled_at`|CREATE TABLE `user_sessions`/);

  await admin.query(`CREATE DATABASE ${freshSchema}`);
  await admin.query(`CREATE DATABASE ${upgradeSchema}`);
  runSql(mysql, instance, freshSchema, schema);
  runSql(mysql, instance, upgradeSchema, before002);
  for (const migration of ["001_drop_trg_patch_insert.sql", "002_add_user_sessions.sql"]) {
    runSql(mysql, instance, upgradeSchema, readFileSync(join(repo, "migrations", migration), "utf8"));
  }

  await admin.query(`CREATE USER '${testUser}'@'localhost' IDENTIFIED BY ?`, [password]);
  for (const database of [freshSchema, upgradeSchema]) {
    // Underscores are wildcards in database-level grants unless escaped.
    const exactDatabase = database.replaceAll("_", "\\_");
    await admin.query(`GRANT TRIGGER ON \`${exactDatabase}\`.* TO '${testUser}'@'localhost'`);
    for (const table of ["users", "analysts", "systems", "patches", "auditlogs"]) {
      const extra = table === "systems" ? ", UPDATE" : "";
      await admin.query(`GRANT SELECT, INSERT, DELETE${extra} ON ${database}.${table} TO '${testUser}'@'localhost'`);
    }
  }
}

async function main() {
  const mysqld = process.argv[2];
  assert.ok(typeof mysqld === "string" && isAbsolute(mysqld), "Supply the absolute path to mysqld");
  const mysql = join(dirname(mysqld), process.platform === "win32" ? "mysql.exe" : "mysql");
  assert.ok(existsSync(mysql), "The mysql client must be installed beside mysqld");
  const password = randomBytes(24).toString("hex");
  const instance = await startDisposableMysql({ mysqld, ...patchFixture });
  try {
    await provisionPatchSchemas(mysql, instance, password);
    const tests = spawnSync(process.execPath, [
      "--test", "--test-reporter=tap", "cybesec backen/test/*.test.js", "frontend/test/*.test.js",
    ], {
      cwd: repo, encoding: "utf8", timeout: 180000, maxBuffer: 8 * 1024 * 1024, windowsHide: true,
      env: {
        ...fixtureEnvironment(),
        CTMS_TEST_BROWSER: "1",
        CTMS_PASSWORD_TEST_MYSQLD: mysqld,
        CTMS_MYSQL_IT: "1",
        CTMS_MYSQL_IT_USER: testUser,
        CTMS_MYSQL_IT_PASSWORD: password,
      },
    });
    process.stdout.write(tests.stdout ?? "");
    process.stderr.write(tests.stderr ?? "");
    if (tests.error) throw tests.error;
    assert.equal(tests.status, 0, "Regression tests failed");
    assert.match(tests.stdout, /^# skipped 0\r?$/m, "Every regression test must run, including MySQL and Chromium");
  } catch (error) {
    throw new Error(error.message.replaceAll(password, "[redacted]").replaceAll(instance.options.password, "[redacted]"));
  } finally {
    await instance.stop();
  }
}

main().catch(error => {
  console.error(error);
  process.exitCode = 1;
});
