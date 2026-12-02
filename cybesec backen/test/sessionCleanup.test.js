const assert = require("node:assert/strict");
const { test } = require("node:test");
const { setImmediate: settle } = require("node:timers/promises");
const { startSessionCleanup } = require("../sessionCleanup");

const minute = 60_000;

test("cleanup limits each run to five batches of up to 100 expired rows", async t => {
  t.mock.timers.enable({ apis: ["setTimeout"] });
  const limits = [];
  const stop = startSessionCleanup({
    async deleteExpiredSessions(limit) {
      limits.push(limit);
      return limits.length < 6 ? limit : 7;
    },
  });
  t.after(stop);

  t.mock.timers.tick(minute - 1);
  assert.deepEqual(limits, []);
  t.mock.timers.tick(1);
  await settle();
  assert.deepEqual(limits, Array(5).fill(100));

  t.mock.timers.tick(minute);
  await settle();
  assert.deepEqual(limits, Array(6).fill(100));
});

test("schedules the next cleanup only after the current run finishes", async t => {
  t.mock.timers.enable({ apis: ["setTimeout"] });
  let calls = 0;
  const firstBatch = Promise.withResolvers();
  const stop = startSessionCleanup({
    async deleteExpiredSessions() {
      calls++;
      return calls === 1 ? firstBatch.promise : 0;
    },
  });
  t.after(() => { firstBatch.resolve(0); return stop(); });

  t.mock.timers.tick(minute);
  assert.equal(calls, 1);
  t.mock.timers.tick(5 * minute);
  assert.equal(calls, 1);
  firstBatch.resolve(0);
  await settle();

  t.mock.timers.tick(minute - 1);
  assert.equal(calls, 1);
  t.mock.timers.tick(1);
  assert.equal(calls, 2);
});

test("logs a database failure without sensitive details and retries on the next interval", async t => {
  t.mock.timers.enable({ apis: ["setTimeout"] });
  const warning = t.mock.method(console, "warn", () => {});
  let calls = 0;
  const stop = startSessionCleanup({
    async deleteExpiredSessions() {
      if (++calls === 1) throw new Error("Fixture database details");
      return 0;
    },
  });
  t.after(stop);

  t.mock.timers.tick(minute);
  await settle();
  assert.equal(calls, 1);
  assert.equal(warning.mock.callCount(), 1);
  assert.doesNotMatch(warning.mock.calls[0].arguments.join(" "), /Fixture database details/);

  t.mock.timers.tick(minute);
  await settle();
  assert.equal(calls, 2);
  await stop();
  t.mock.timers.tick(2 * minute);
  assert.equal(calls, 2);
});

test("stopping during a full batch waits for it and prevents any further work", async t => {
  t.mock.timers.enable({ apis: ["setTimeout"] });
  let calls = 0;
  const batch = Promise.withResolvers();
  const stop = startSessionCleanup({
    deleteExpiredSessions() {
      calls++;
      return batch.promise;
    },
  });
  t.after(() => { batch.resolve(100); return stop(); });

  t.mock.timers.tick(minute);
  let stopped = false;
  const stopping = stop().then(() => { stopped = true; });
  await settle();
  assert.equal(stopped, false);
  assert.equal(calls, 1);

  batch.resolve(100);
  await stopping;
  t.mock.timers.tick(5 * minute);
  assert.equal(calls, 1);
});
