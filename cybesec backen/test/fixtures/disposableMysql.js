const assert = require("node:assert/strict");
const { execFileSync, spawn } = require("node:child_process");
const { randomBytes } = require("node:crypto");
const { once } = require("node:events");
const { existsSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } = require("node:fs");
const { createServer } = require("node:net");
const { tmpdir } = require("node:os");
const { dirname, isAbsolute, join } = require("node:path");
const { setTimeout: delay } = require("node:timers/promises");
const mysql = require("mysql2/promise");

const host = "127.0.0.1";

async function reservePort(port) {
  const server = createServer();
  server.listen(port, host);
  await once(server, "listening");
  const selected = server.address().port;
  await new Promise(resolve => server.close(resolve));
  return selected;
}

async function startDisposableMysql({ mysqld, port = 0, serverUuid }) {
  assert.ok(typeof mysqld === "string" && isAbsolute(mysqld) && existsSync(mysqld), "Supply the absolute path to mysqld");
  port = await reservePort(port);
  const parent = realpathSync(tmpdir());
  const directory = mkdtempSync(join(parent, "ctms-mysql-"));
  assert.equal(dirname(realpathSync(directory)), parent);
  const data = join(directory, "data");
  const log = join(directory, "mysqld.log");
  const password = randomBytes(24).toString("hex");
  const options = { host, port, user: "root", password, connectTimeout: 1000 };
  let instance, exited, admin;
  let verified = false;

  async function stop() {
    if (verified) await admin.query("SHUTDOWN").catch(() => instance.kill());
    else if (instance?.exitCode === null) instance.kill();
    await admin?.end().catch(() => {});
    await exited;
    rmSync(directory, { recursive: true, force: true });
  }

  try {
    const config = ["--no-defaults", `--datadir=${data}`, "--lower-case-table-names=1"];
    execFileSync(mysqld, [...config, "--initialize-insecure", `--log-error=${log}`], {
      windowsHide: true, timeout: 90000,
    });
    if (serverUuid) writeFileSync(join(data, "auto.cnf"), `[auto]\nserver-uuid=${serverUuid}\n`);

    const init = join(directory, "init.sql");
    writeFileSync(init, `ALTER USER 'root'@'localhost' IDENTIFIED BY '${password}';\n`, { mode: 0o600 });
    const args = [
      ...config, `--bind-address=${host}`, `--port=${port}`, "--mysqlx=OFF",
      `--pid-file=${join(directory, "mysqld.pid")}`, `--init-file=${init}`, `--log-error=${log}`,
    ];
    if (process.platform !== "win32") args.push(`--socket=${join(directory, "mysql.sock")}`);
    instance = spawn(mysqld, args, { windowsHide: true, stdio: "ignore" });
    exited = new Promise(resolve => instance.once("close", resolve));
    let launchError;
    instance.once("error", error => { launchError = error; });

    for (let attempt = 0; attempt < 60 && !admin; attempt++) {
      if (launchError) throw launchError;
      if (instance.exitCode !== null) break;
      try {
        admin = await mysql.createConnection(options);
      } catch {
        await delay(150);
      }
    }
    if (!admin) {
      const details = existsSync(log) ? readFileSync(log, "utf8").replaceAll(password, "[redacted]").slice(-3000) : "";
      throw new Error(`Disposable MySQL did not start on port ${port}.\n${details}`);
    }
    const [[identity]] = await admin.query("SELECT @@datadir AS dataDirectory, @@port AS port, @@server_uuid AS uuid");
    assert.equal(realpathSync(identity.dataDirectory), realpathSync(data));
    verified = true;
    assert.equal(Number(identity.port), port);
    if (serverUuid) assert.equal(identity.uuid, serverUuid);
    return { admin, directory, options, stop };
  } catch (error) {
    await stop();
    throw error;
  }
}

module.exports = { startDisposableMysql };
