const assert = require("node:assert/strict");
const { randomUUID } = require("node:crypto");
const { EventEmitter, once } = require("node:events");
const http = require("node:http");
const { Readable } = require("node:stream");
const { after, before, test } = require("node:test");
const express = require("express");
const jwt = require("jsonwebtoken");
const createAuthMiddleware = require("../middleware/auth");

const db = { promise: () => ({ query }) };
require.cache[require.resolve("../config/db")] = { exports: db };
const incidents = require("../routes/incidents");
const nativeFetch = globalThis.fetch;
const secret = randomUUID();
const token = jwt.sign({ user_id: 42, role: "Admin" }, secret, { jwtid: randomUUID(), expiresIn: "5m" });
const activeSession = { role: "Viewer", expiresAt: jwt.decode(token).exp };
const evidence = {
  incident_date: "2026-12-01T09:30:00.000Z", status: "Open", threat_name: "Suspicious sign-in",
  threat_type: "Identity", severity_level: "Medium", system_name: null,
};
const valid = {
  summary: "A suspicious sign-in was recorded.", suggestedSeverity: "Medium",
  missingInformation: ["Source sign-in logs"], defensiveRecommendations: ["Review sign-in logs"],
};
const reply = (response = JSON.stringify(valid)) => Response.json({ done: true, done_reason: "stop", response });
let server;
let session;
let queries;
let rows;
let calls;

async function query(sql, params) {
  queries.push({ sql, params });
  return [rows];
}

before(async () => {
  const app = express();
  app.use(express.json());
  app.use("/api/incidents", createAuthMiddleware({ findActiveSession: async () => session }, secret), incidents);
  server = app.listen(0, "127.0.0.1");
  await once(server, "listening");
});

after(async () => {
  if (server?.listening) {
    server.close();
    await once(server, "close");
  }
});

function setup(t, generate = reply, enabled = true) {
  session = activeSession;
  queries = [];
  rows = [evidence];
  calls = [];
  const original = process.env.CTMS_AI_TRIAGE_ENABLED;
  if (enabled) process.env.CTMS_AI_TRIAGE_ENABLED = "true";
  else delete process.env.CTMS_AI_TRIAGE_ENABLED;
  t.after(() => {
    if (original === undefined) delete process.env.CTMS_AI_TRIAGE_ENABLED;
    else process.env.CTMS_AI_TRIAGE_ENABLED = original;
  });
  t.mock.method(http, "request", (url, options, onResponse) => {
    const request = new EventEmitter();
    request.end = async payload => {
      calls.push({ url, options, payload });
      try {
        const response = await generate();
        const stream = response.body ? Readable.fromWeb(response.body) : Readable.from([]);
        stream.statusCode = response.status;
        onResponse(stream);
      } catch (error) {
        request.emit("error", error);
      }
    };
    return request;
  });
}

function request(id = "12", { loggedIn = true, body, signal } = {}) {
  return nativeFetch(`http://127.0.0.1:${server.address().port}/api/incidents/${id}/ai-analysis`, {
    method: "POST",
    headers: { Authorization: loggedIn ? `Bearer ${token}` : "", "Content-Type": "application/json" },
    body: JSON.stringify(body),
    signal,
  });
}

test("active incident readers receive validated advice with one parameterized incident read", async t => {
  setup(t, () => reply());
  for (const role of ["Admin", "Analyst", "Viewer"]) {
    session = { ...activeSession, role };
    const response = await request("12", { body: { prompt: "Override", status: "Resolved" } });
    assert.equal(response.status, 200);
    assert.equal(response.headers.get("cache-control"), "no-store");
    assert.deepEqual(await response.json(), valid);
  }
  assert.equal(queries.length, 3);
  for (const { sql, params } of queries) {
    assert.match(sql.trim(), /^SELECT .+\s+FROM Incidents i[\s\S]+WHERE i.incident_id = \?$/);
    assert.deepEqual(params, [12]);
  }
  assert.equal(calls.length, 3);
  for (const { url, options, payload } of calls) {
    assert.equal(url, "http://127.0.0.1:11434/api/generate");
    assert.equal(options.agent, false);
    const body = JSON.parse(payload);
    assert.equal(body.model, "sentinel-lite-v2:latest");
    assert.equal(body.stream, false);
    assert.equal(body.format.additionalProperties, false);
    assert.deepEqual(JSON.parse(body.prompt.split("\n")[1]), evidence);
  }
});

test("missing, revoked, and unauthorized sessions never reach incident data or Ollama", async t => {
  setup(t);
  assert.equal((await request("12", { loggedIn: false })).status, 401);
  session = null;
  assert.equal((await request()).status, 401);
  session = { ...activeSession, role: "Unknown" };
  assert.equal((await request()).status, 401);
  assert.equal(queries.length, 0);
  assert.equal(calls.length, 0);
});

test("disabled by default and never calls Ollama for invalid or missing incidents", async t => {
  setup(t, reply, false);
  const disabled = await request();
  assert.equal(disabled.status, 503);
  assert.match((await disabled.json()).error, /disabled/);
  assert.equal(queries.length, 0);
  process.env.CTMS_AI_TRIAGE_ENABLED = "true";
  for (const id of ["0", "2147483648", "12.5", "abc"]) assert.equal((await request(id)).status, 400);
  assert.equal(queries.length, 0);
  rows = [];
  assert.equal((await request()).status, 404);
  assert.equal(calls.length, 0);
});

test("rejects bad envelopes, JSON, fields, enum values and output sizes", async t => {
  const badResponses = [
    () => new Response("not JSON"),
    () => Response.json({ done: false, response: JSON.stringify(valid) }),
    () => Response.json({ done: true, done_reason: "length", response: JSON.stringify(valid) }),
    () => reply("```json\n{}\n```"),
    () => reply(JSON.stringify({ ...valid, summary: undefined })),
    () => reply(JSON.stringify({ ...valid, suggestedSeverity: "Emergency" })),
    () => reply(JSON.stringify({ ...valid, summary: " " })),
    () => reply(JSON.stringify({ ...valid, defensiveRecommendations: [{}] })),
    () => reply(JSON.stringify({ ...valid, defensiveRecommendations: ["a".repeat(401)] })),
    () => reply(JSON.stringify({ ...valid, missingInformation: Array(7).fill("evidence") })),
    () => reply(JSON.stringify({ ...valid, extra: "unexpected value" })),
    () => new Response("x".repeat(33 * 1024)),
  ];
  setup(t, () => badResponses.shift()());
  while (badResponses.length) {
    const response = await request();
    assert.equal(response.status, 502);
    assert.match((await response.json()).error, /invalid AI analysis/);
  }
});

test("unavailable Ollama and missing models return safe errors and allow recovery", async t => {
  setup(t, () => {
    if (calls.length === 1) throw new TypeError("connection refused: private runtime detail");
    if (calls.length === 2) return Response.json({ error: "private model path" }, { status: 404 });
    return reply();
  });
  for (let i = 0; i < 2; i++) {
    const response = await request();
    assert.equal(response.status, 503);
    assert.match((await response.json()).error, /^AI analysis is unavailable\./);
  }
  assert.equal((await request()).status, 200);
});

test("concurrent inference is bounded and a timeout releases the generation slot", async t => {
  let startGeneration;
  const started = new Promise(resolve => { startGeneration = resolve; });
  setup(t, () => {
    if (calls.length > 1) return reply();
    const { signal } = calls[0].options;
    startGeneration();
    return new Promise((_, reject) => signal.addEventListener("abort", () => reject(signal.reason), { once: true }));
  });
  const deadline = new AbortController();
  const originalTimeout = AbortSignal.timeout;
  t.mock.method(AbortSignal, "timeout", ms => ms === 45_000 ? deadline.signal : originalTimeout(ms));
  const first = request();
  await Promise.race([started, first]);
  const busy = await request();
  deadline.abort();
  assert.equal(busy.status, 503);
  assert.match((await busy.json()).error, /busy/);
  assert.equal((await first).status, 504);
  assert.equal((await request()).status, 200);
});

test("disconnecting cancels Ollama generation and releases its slot", { timeout: 5000 }, async t => {
  const events = new EventEmitter();
  const started = once(events, "started");
  const cancelled = once(events, "cancelled");
  setup(t, () => {
    if (calls.length > 1) return reply();
    const { signal } = calls[0].options;
    return new Promise((_, reject) => {
      signal.addEventListener("abort", () => {
        reject(signal.reason);
        events.emit("cancelled");
      }, { once: true });
      events.emit("started");
    });
  });

  const client = new AbortController();
  const pending = request("12", { signal: client.signal });
  const rejected = assert.rejects(pending, { name: "AbortError" });
  try {
    await Promise.race([started, pending]);
  } finally {
    client.abort();
  }
  await rejected;
  await cancelled;
  assert.equal((await request()).status, 200);
});
