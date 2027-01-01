import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import test from "node:test";

// Nothing here reaches a real service or profile. Logs go to a temporary directory.
const originalDirectory = process.cwd();
const temporaryDirectory = mkdtempSync(path.join(tmpdir(), "follower-revert-"));
process.chdir(temporaryDirectory);
Object.assign(process.env, {
  SUPABASE_URL: "https://db.example.test",
  SUPABASE_SERVICE_ROLE_SECRET: "test",
  HEYREACH_API_KEY: "test",
  JOB_COMPLETE_WEBHOOK_URL: "https://hook.example.test/",
});
const { retryFollowerScrapeJob } = await import("../lib/follower-jobs.js");
const { requestPositionRevert } = await import("../lib/follower-position.js");
const { startNextFollowerJob } = await import("../lib/follower-job-worker.js");
const { runFollowerScrapeJob } = await import("../workflows/follower-scrape-job.js");

test.after(() => {
  process.chdir(originalDirectory);
  rmSync(temporaryDirectory, { recursive: true, force: true });
});

const list = { listId: "5", chunkIndex: 0, searchUrl: "u", leadCount: 1 };
const finishedLists = {
  chunking: { status: "completed", chunks: [{ url: "u" }] },
  scrape: { status: "completed", lists: [list] },
  settle: { status: "completed", lists: [list] },
};

// HeyReach always fails, so a run that gets as far as reading its leads fails.
function setup(t, stepCounts, fields = {}) {
  const job = {
    id: "job", status: "running", phase: "starting", search_url: "u", company: "Acme", company_urn: "10",
    sender_choice: "7", org_unit_id: "1", selected_account_id: "7", list_id: "5",
    created_at: new Date().toISOString(), updated_at: new Date().toISOString(),
    stats: { goLoginProfile: { id: "gl" }, skipEnrichment: true },
    step_counts: { cleanup: { status: "pending" }, ...stepCounts },
    ...fields,
  };
  const world = { job, webhooks: [], added: [], removed: [], onRemove: null };
  const json = (body, status = 200) => new Response(JSON.stringify(body), { status });

  t.mock.method(console, "error", () => {});
  t.mock.method(globalThis, "fetch", async (input, init = {}) => {
    const url = new URL(input);
    if (url.hostname === "hook.example.test") return world.webhooks.push(JSON.parse(init.body)), json({});
    if (url.hostname !== "db.example.test") return json({ error: "down" }, 400);
    const matches = [...url.searchParams].every(([key, filter]) => {
      if (["select", "order", "limit"].includes(key)) return true;
      const [, operator, value] = filter.match(/^(\w+)\.(.*)$/s);
      const actual = key === "step_counts->cleanup->>status" ? job.step_counts.cleanup?.status : job[key];
      return operator === "eq" ? actual === value : value.slice(1, -1).split(",").includes(actual);
    });
    if (matches && init.method === "PATCH") Object.assign(job, JSON.parse(init.body));
    return json(matches ? [structuredClone(job)] : []);
  });
  world.options = {
    addPosition: async ({ goLoginProfileId }) => {
      world.added.push(goLoginProfileId);
      return { positionId: "new", vanityName: "ada" };
    },
    removePosition: async ({ positionId, goLoginProfileId }) => {
      world.removed.push([goLoginProfileId, positionId]);
      await world.onRemove?.();
      return { deleted: true, verified: true };
    },
  };
  return world;
}

/** Runs the next follower job to its end. False when there was none. */
async function processNextFollowerJobOnce(options) {
  const run = await startNextFollowerJob(options);
  await run?.done;
  return Boolean(run);
}

const added = { status: "completed", positionId: "42" };

test("a failed job takes its position off the profile before it can be retried", async (t) => {
  const world = setup(t, { position: added, ...finishedLists });
  world.onRemove = () => assert.equal(world.job.status, "running");
  await assert.rejects(runFollowerScrapeJob("job", world.options));
  assert.deepEqual(world.removed, [["gl", "42"]]);
  assert.equal(world.job.status, "failed");
  assert.equal(world.job.step_counts.cleanup.status, "completed");
  assert.equal(world.webhooks[0].position.reverted, true);
});

test("a stopped job takes its position off the profile", async (t) => {
  const world = setup(t, { position: added }, { status: "cancelled" });
  await assert.rejects(runFollowerScrapeJob("job", world.options), { name: "JobCancelledError" });
  assert.deepEqual(world.removed, [["gl", "42"]]);
  assert.equal(world.job.status, "cancelled");
});

test("a failed revert is recorded and keeps the job's own error", async (t) => {
  const world = setup(t, { position: added, ...finishedLists });
  world.onRemove = () => { throw new Error("LinkedIn is logged out"); };
  await assert.rejects(runFollowerScrapeJob("job", world.options));
  assert.equal(world.job.status, "failed");
  assert.notEqual(world.job.error_message, "LinkedIn is logged out");
  assert.deepEqual(
    [world.job.step_counts.cleanup.status, world.job.step_counts.cleanup.error],
    ["failed", "LinkedIn is logged out"],
  );
});

test("a company changed by hand, or a position never added, is left alone", async (t) => {
  const manual = setup(t, { position: { ...added, manual: true }, ...finishedLists });
  await assert.rejects(runFollowerScrapeJob("job", manual.options));
  assert.deepEqual(manual.removed, []);

  const never = setup(t, { position: { status: "pending" } });
  never.options.addPosition = async () => { throw new Error("no browser"); };
  await assert.rejects(runFollowerScrapeJob("job", never.options), /no browser/);
  assert.deepEqual(never.removed, []);
});

test("a retry adds a removed position again, and removes the new one", async (t) => {
  const world = setup(
    t,
    { position: added, chunking: finishedLists.chunking, cleanup: { status: "completed" } },
    { status: "failed" },
  );
  await retryFollowerScrapeJob("job");
  assert.equal(world.job.step_counts.position.status, "pending");
  world.job.status = "running";
  await assert.rejects(runFollowerScrapeJob("job", world.options));
  assert.deepEqual([world.added, world.removed], [["gl"], [["gl", "new"]]]);
});

test("a retry with finished lists does not touch the profile again", async (t) => {
  const world = setup(
    t,
    { position: added, ...finishedLists, cleanup: { status: "completed" } },
    { status: "failed" },
  );
  await retryFollowerScrapeJob("job");
  world.job.status = "running";
  await assert.rejects(runFollowerScrapeJob("job", world.options));
  assert.deepEqual([world.added, world.removed], [[], []]);
});

test("a retry clicked while the position is being removed adds it again", async (t) => {
  const world = setup(t, { position: added }, { status: "cancelled" });
  world.onRemove = () => retryFollowerScrapeJob("job");
  await assert.rejects(runFollowerScrapeJob("job", world.options), { name: "JobCancelledError" });
  assert.equal(world.job.status, "pending");
  world.onRemove = null;
  await processNextFollowerJobOnce(world.options).catch(() => {});
  world.job.status = "running";
  await assert.rejects(runFollowerScrapeJob("job", world.options));
  assert.deepEqual(world.added.slice(0, 1), ["gl"]);
});

test("the worker reverts a stopped queued retry and a job it lost in a crash", async (t) => {
  const stopped = setup(
    t,
    requestPositionRevert({ position: added, cleanup: { status: "pending" } }),
    { status: "cancelled" },
  );
  assert.equal(await processNextFollowerJobOnce(stopped.options), true);
  assert.equal(await processNextFollowerJobOnce(stopped.options), false);
  assert.deepEqual(stopped.removed, [["gl", "42"]]);

  const crashed = setup(t, { position: added }, { updated_at: "2020-01-01T00:00:00Z" });
  assert.equal(await processNextFollowerJobOnce(crashed.options), true);
  assert.equal(crashed.job.status, "failed");
  assert.deepEqual(crashed.removed, [["gl", "42"]]);
});

test("jobs that ended before this feature are not touched", async (t) => {
  const world = setup(t, { position: added }, { status: "failed" });
  assert.equal(await processNextFollowerJobOnce(world.options), false);
  assert.deepEqual(world.removed, []);
});
