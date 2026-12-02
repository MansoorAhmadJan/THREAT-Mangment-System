const intervalMs = 60_000;
const batchSize = 100;
const maxBatchesPerRun = 5;

function startSessionCleanup(sessionStore) {
  let timer;
  let inFlight;
  let stopped = false;

  function schedule() {
    timer = setTimeout(() => {
      inFlight = cleanExpiredSessions();
    }, intervalMs);
    timer.unref();
  }

  async function cleanExpiredSessions() {
    try {
      for (let batch = 0; batch < maxBatchesPerRun && !stopped; batch++) {
        const deleted = await sessionStore.deleteExpiredSessions(batchSize);
        if (deleted < batchSize) break;
      }
    } catch {
      console.warn("Expired session cleanup failed. Retrying on the next interval.");
    } finally {
      if (!stopped) schedule();
    }
  }

  schedule();

  return async function stopSessionCleanup() {
    stopped = true;
    clearTimeout(timer);
    await inFlight;
  };
}

module.exports = { startSessionCleanup };
