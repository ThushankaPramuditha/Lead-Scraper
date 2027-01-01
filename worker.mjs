import { isLocalTestMode } from "./lib/job-queue-mode.js";
import { parallelJobLimit } from "./lib/job-slots.js";
import { runWorkerLoop } from "./lib/job-worker.js";

if (process.argv.includes("--local") && !isLocalTestMode()) {
  console.error(
    "[worker] Set LOCAL_TEST_MODE=true in .env first. Without it this worker would take live jobs.",
  );
  process.exit(1);
}

const signal = {
  aborted: false,
};

function requestShutdown(signalName) {
  if (signal.aborted) {
    return;
  }

  signal.aborted = true;
  console.log(`[worker] Received ${signalName}, shutting down after the running jobs.`);
}

process.on("SIGINT", () => {
  requestShutdown("SIGINT");
});

process.on("SIGTERM", () => {
  requestShutdown("SIGTERM");
});

console.log(
  isLocalTestMode()
    ? "[worker] Local test mode: running only product jobs queued in local test mode."
    : `[worker] Heyreach scrape worker started. Up to ${parallelJobLimit()} jobs run at once.`,
);
await runWorkerLoop({ signal });
console.log("[worker] Heyreach scrape worker stopped.");
