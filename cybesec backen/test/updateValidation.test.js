const assert = require("node:assert/strict");
const { once } = require("node:events");
const { after, before, test } = require("node:test");
const express = require("express");

const queries = [];
const dbPath = require.resolve("../config/db");
require.cache[dbPath] = {
  exports: {
    query(sql, params, callback) {
      queries.push({ sql, params });
      callback(null, { affectedRows: 1 });
    },
  },
};
const threats = require("../routes/threats");
const systems = require("../routes/systems");
const incidents = require("../routes/incidents");
delete require.cache[dbPath];

let server;

before(async () => {
  const app = express();
  app.use(express.json());
  app.use((req, res, next) => {
    req.user = { user_id: 1, role: "Admin" };
    next();
  });
  app.use("/threats", threats);
  app.use("/systems", systems);
  app.use("/incidents", incidents);
  server = app.listen(0, "127.0.0.1");
  await once(server, "listening");
});

after(async () => {
  if (server?.listening) await new Promise((resolve) => server.close(resolve));
});

function request(method, path, payload) {
  return fetch(`http://127.0.0.1:${server.address().port}${path}`, {
    method,
    headers: payload === undefined ? undefined : { "Content-Type": "application/json" },
    body: payload === undefined ? undefined : JSON.stringify(payload),
  });
}

async function invalidRequest(method, path, field, payload) {
  queries.length = 0;
  const response = await request(method, path, payload);
  assert.equal(response.status, 400, `${method} ${path} must reject ${field}`);
  const { errors } = await response.json();
  assert.ok(errors.some((error) => error.path === field));
  assert.deepEqual(queries, []);
}

for (const { route, table, field, max, parameter, payload } of [
  {
    route: "/threats/1", table: "Threats", field: "description", max: 2000, parameter: 3,
    payload: { threat_name: "Suspicious sign-in", threat_type: "Identity", severity_level: "Medium" },
  },
  {
    route: "/systems/1", table: "Systems", field: "os_type", max: 50, parameter: 1,
    payload: { system_name: "Workstation", ip_address: "192.0.2.2" },
  },
]) {
  test(`${field} is trimmed on update, remains optional, and enforces the length bounds`, async () => {
    for (const [input, expected] of [["  Linux  ", "Linux"], ["a", "a"], [` ${"a".repeat(max)} `, "a".repeat(max)]]) {
      queries.length = 0;
      const response = await request("PUT", route, { ...payload, [field]: input });
      assert.equal(response.status, 200);
      await response.json();
      assert.ok(queries[0].sql.startsWith(`UPDATE ${table} SET`));
      assert.equal(queries[0].params[parameter], expected);
    }

    queries.length = 0;
    const omitted = await request("PUT", route, payload);
    assert.equal(omitted.status, 200);
    await omitted.json();
    assert.equal(queries[0].params[parameter], undefined);

    for (const input of ["", "   ", "a".repeat(max + 1), 42, null, ["Linux"]]) {
      await invalidRequest("PUT", route, field, { ...payload, [field]: input });
    }
  });
}

for (const method of ["PUT", "DELETE"]) {
  test(`${method} incident rejects IDs outside the positive database integer range`, async () => {
    const payload = method === "PUT" ? { status: "Resolved" } : undefined;
    for (const id of ["1", "12", "2147483647"]) {
      queries.length = 0;
      const response = await request(method, `/incidents/${id}`, payload);
      assert.equal(response.status, 200);
      await response.json();
      assert.ok(queries[0].sql.includes("WHERE incident_id=?"));
      assert.equal(queries[0].params.at(-1), id);
    }
    for (const id of ["0", "-1", "1.5", "abc", "2147483648"]) {
      await invalidRequest(method, `/incidents/${id}`, "id", payload);
    }
  });
}
