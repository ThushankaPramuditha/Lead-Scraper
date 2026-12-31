import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import test from "node:test";
import { fileURLToPath } from "node:url";

import { initialJobStatus, isWaitingJobStatus } from "../lib/job-queue-mode.js";
import { processNextJobOnce } from "../lib/job-worker.js";
import { claimScrapeJobForRun, getNextPendingScrapeJob } from "../lib/jobs.js";

const ENV_NAMES = ["SUPABASE_URL", "SUPABASE_SERVICE_ROLE_SECRET", "LOCAL_TEST_MODE"];

// Every database call goes to this stub, never to a real server.
function setup(t, mode) {
  const saved = ENV_NAMES.map((name) => [name, process.env[name]]);
  const calls = [];
  process.env.SUPABASE_URL = "https://db.example.test";
  process.env.SUPABASE_SERVICE_ROLE_SECRET = "test";
  if (mode) process.env.LOCAL_TEST_MODE = mode;
  else delete process.env.LOCAL_TEST_MODE;
  t.mock.method(globalThis, "fetch", async (url, init = {}) => {
    calls.push({
      url: decodeURIComponent(String(url)),
      body: init.body ? JSON.parse(init.body) : null,
    });
    return new Response("[]", { status: 200 });
  });
  t.after(() => {
    for (const [name, value] of saved) {
      if (value === undefined) delete process.env[name];
      else process.env[name] = value;
    }
  });
  return calls;
}

test("local test mode queues and claims only local jobs", async (t) => {
  const calls = setup(t, "true");

  assert.equal(initialJobStatus({ chunkSalesNav: true }), "local_pending");
  assert.equal(initialJobStatus(), "local_pending");
  await getNextPendingScrapeJob();
  await claimScrapeJobForRun("job-1");
  assert.equal(calls.length, 2);
  for (const call of calls) {
    assert.match(call.url, /status=in\.\(local_pending\)/);
  }
  assert.ok(calls[1].body.updated_at);
});

test("the local worker never touches the team's running jobs", async (t) => {
  const calls = setup(t, "true");

  assert.equal(await processNextJobOnce(), false);
  assert.equal(calls.length, 1);
  assert.match(calls[0].url, /status=in\.\(local_pending\)/);
});

test("the live queue is unchanged and ignores local jobs", async (t) => {
  const calls = setup(t, null);

  assert.equal(initialJobStatus({ chunkSalesNav: true }), "chunk_pending");
  assert.equal(initialJobStatus(), "pending");
  await getNextPendingScrapeJob();
  await claimScrapeJobForRun("job-1");
  for (const call of calls) {
    assert.match(call.url, /status=in\.\(pending,queued,chunk_pending\)/);
  }
  assert.equal(isWaitingJobStatus("local_pending"), true);
  assert.equal(isWaitingJobStatus("running"), false);
});

test("worker:local refuses to start without local test mode", () => {
  // No database settings are passed, so this can never reach a real queue.
  const { status, stderr } = spawnSync(
    process.execPath,
    [fileURLToPath(new URL("../worker.mjs", import.meta.url)), "--local"],
    { env: { SystemRoot: process.env.SystemRoot || "" }, encoding: "utf8", timeout: 10_000 },
  );

  assert.equal(status, 1);
  assert.match(stderr, /LOCAL_TEST_MODE=true/);
});
