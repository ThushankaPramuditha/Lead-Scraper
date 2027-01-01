import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import test from "node:test";

// Nothing here reaches a real service. Logs go to a temporary directory.
const originalDirectory = process.cwd();
const temporaryDirectory = mkdtempSync(path.join(tmpdir(), "parallel-jobs-"));
process.chdir(temporaryDirectory);
Object.assign(process.env, {
  SUPABASE_URL: "https://db.example.test",
  SUPABASE_SERVICE_ROLE_SECRET: "test",
  HEYREACH_EMAIL: "test",
  HEYREACH_PASSWORD: "test",
  HEYREACH_API_KEY: "test",
  RAPIDAPI_KEY: "test",
});
delete process.env.LOCAL_TEST_MODE;
delete process.env.JOB_COMPLETE_WEBHOOK_URL;
const { runWorkerLoop, startNextJob } = await import("../lib/job-worker.js");
const { insertWithNewIds } = await import("../lib/lead-ids.js");
const slots = await import("../lib/job-slots.js");

test.after(() => {
  process.chdir(originalDirectory);
  rmSync(temporaryDirectory, { recursive: true, force: true });
});

const TABLE = "Leads_autoscrape_nonpremium";
const pause = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

async function until(check, message) {
  for (let i = 0; i < 500; i += 1) {
    if (check()) return;
    await pause(10);
  }
  assert.fail(`Timed out: ${message}`);
}

function productJob(id, sender, { product = id, ...fields } = {}) {
  return {
    id, status: "pending", phase: "queued", search_url: `u-${id}`, product_id: product, product_name: product,
    sender_choice: sender, org_unit_id: "1", stats: {}, step_counts: {},
    created_at: new Date().toISOString(), updated_at: new Date().toISOString(), ...fields,
  };
}

// A scrape stays unfinished until its job is in world.ready.
function setup(t, jobs, leads = {}) {
  const world = {
    tables: { scrape_jobs: jobs, follower_scrape_jobs: [], weekly_searches: [] },
    started: [], senders: {}, ready: new Set(), oneJobRule: false, signal: { aborted: false },
  };
  const json = (body, status = 200) => new Response(JSON.stringify(body), { status });

  async function database(url, init) {
    await pause(1);
    const rows = (world.tables[decodeURIComponent(url.pathname.split("/").pop())] ||= []);
    const body = init.body ? JSON.parse(init.body) : null;
    if (init.method === "POST") {
      if (body.some((row) => rows.some((item) => item.id === row.id))) {
        return json({ message: "duplicate key value violates unique constraint" }, 409);
      }
      rows.push(...body);
      return json(body, 201);
    }
    const found = rows.filter((row) =>
      [...url.searchParams].every(([key, filter]) => {
        if (["select", "order", "limit", "offset"].includes(key)) return true;
        const [, operator, value] = filter.match(/^(\w+)\.(.*)$/s);
        const actual = String(row[key] ?? "");
        if (operator === "eq") return actual === value;
        if (operator === "gte") return actual >= value;
        if (operator === "lte") return actual <= value;
        return value.slice(1, -1).split(",").map((item) => item.replace(/^"|"$/g, "")).includes(actual);
      }),
    );
    if (init.method === "PATCH") {
      if (world.oneJobRule && body.phase === "starting" && rows.some((row) => row.status === "running")) {
        return json({ message: "duplicate key value violates unique constraint" }, 409);
      }
      return json(found.map((row) => Object.assign(row, body)));
    }
    if (url.searchParams.get("order") === "id.desc") found.sort((a, b) => b.id - a.id);
    const offset = Number(url.searchParams.get("offset") || 0);
    return json(found.slice(offset, offset + Number(url.searchParams.get("limit") || 1000)));
  }

  t.mock.method(console, "warn", () => {});
  t.mock.method(globalThis, "fetch", async (input, init = {}) => {
    const url = new URL(input);
    if (url.hostname === "db.example.test") return database(url, init);
    if (url.hostname.endsWith("rapidapi.com")) {
      return json({ success: true, data: { basic_info: { fullname: url.searchParams.get("username") } } });
    }
    assert.equal(url.hostname, "api.heyreach.io");
    const action = url.pathname.split("/").pop();
    if (action === "Authenticate") return json({ result: { accessToken: "token" } });
    if (action === "GetLinkedInAccountsForTennant") {
      return json({
        result: [7, 8].map((id) => ({
          id, hasNavigator: true, isValidNavigator: true, connectionRequestCooldown: false, hasProxyIssue: false,
        })),
      });
    }
    if (action === "CreateLinkedInSalesNavigatorLeadsSearch") {
      const { searchUrl, linkedInAccountIds } = JSON.parse(init.body);
      const id = searchUrl.slice(2);
      world.started.push(id);
      world.senders[id] = String(linkedInAccountIds[0]);
      return json({ result: { id: world.started.length } });
    }
    const leadsOf = (listId) => leads[world.started[listId - 1]] || [`lead-${listId}`];
    if (action === "GetPaginatedLists") {
      const waiting = [...world.started];
      await until(() => world.signal.aborted || waiting.some((id) => world.ready.has(id)), "a finished list");
      while (world.tables.scrape_jobs.every((job) => job.status !== "running")) await pause(5);
      const items = world.started.map((id, index) => ({
        id: index + 1, count: leadsOf(index + 1).length,
        search: { currentResults: leadsOf(index + 1).length, totalResults: leadsOf(index + 1).length, searchStatus: 2 },
      }));
      return json({ result: { items, totalCount: items.length } });
    }
    const { listId, offset, limit } = JSON.parse(init.body);
    const items = leadsOf(Number(listId)).map((name) => ({ firstName: name, profileUrl: `https://www.linkedin.com/in/${name}` }));
    return json({ items: items.slice(offset, offset + limit), totalCount: items.length });
  });

  world.job = (id) => world.tables.scrape_jobs.find((job) => job.id === id);
  world.start = (parallelJobs) => {
    const loop = runWorkerLoop({ signal: world.signal, pollIntervalMs: 20, parallelJobs });
    return async () => {
      jobs.forEach((job) => world.ready.add(job.id));
      await until(() => jobs.every((job) => job.status === "completed" || job.status === "failed"), "all jobs");
      world.signal.aborted = true;
      await loop;
      assert.deepEqual(jobs.map((job) => [job.status, job.error_message ?? null]), jobs.map(() => ["completed", null]));
    };
  };
  return world;
}

test("jobs with different senders run together, up to the limit", async (t) => {
  const world = setup(t, [productJob("a", "7"), productJob("b", "8"), productJob("c", "random")]);
  const finish = world.start(2);
  await until(() => world.started.length === 2, "two scrapes");
  await pause(150);
  assert.deepEqual(world.started.toSorted(), ["a", "b"]);
  assert.equal(world.job("c").status, "pending");
  await finish();
  assert.equal(world.started.length, 3);
});

test("a job waits for a sender that is in use, and later jobs go first", async (t) => {
  const world = setup(t, [productJob("a", "7"), productJob("same", "7"), productJob("c", "8")]);
  const finish = world.start(3);
  await until(() => world.started.length === 2, "two scrapes");
  await pause(150);
  assert.deepEqual(world.started.toSorted(), ["a", "c"]);
  assert.equal(world.job("same").status, "pending");
  await finish();
});

test("random jobs choose senders that no other job uses", async (t) => {
  const world = setup(t, [productJob("a", "7"), productJob("b", "random")]);
  const finish = world.start(2);
  await until(() => world.started.length === 2, "two scrapes");
  assert.deepEqual(world.senders, { a: "7", b: "8" });
  await finish();
});

test("jobs that share a GoLogin profile do not overlap", () => {
  const job = (senderChoice, id) => ({ senderChoice, goLoginProfile: { id } });
  slots.hold("a", slots.accountKeys(job("7", "g1")));
  assert.equal(slots.areFree(slots.accountKeys(job("8", "g1"))), false);
  assert.equal(slots.areFree(slots.accountKeys(job("8", "g2"))), true);
  slots.release("a");
  assert.equal(slots.areFree(slots.accountKeys(job("8", "g1"))), true);
});

test("jobs for one product save each person once, and ids never clash", async (t) => {
  const shared = Array.from({ length: 6 }, (_, index) => `shared-${index}`);
  const world = setup(
    t,
    [productJob("a", "7", { product: "p" }), productJob("b", "8", { product: "p" })],
    { a: [...shared, "only-a"], b: [...shared, "only-b"] },
  );
  const finish = world.start(2);
  await until(() => world.started.length === 2, "two scrapes");
  await finish();
  const names = world.tables[TABLE].map((row) => row.linkedin_username);
  assert.deepEqual(names.toSorted(), ["only-a", "only-b", ...shared]);
});

test("leads saved at the same moment get different ids", async (t) => {
  const world = setup(t, []);
  const saved = await Promise.all(
    Array.from({ length: 5 }, (_, job) => insertWithNewIds("leads", [{ job }, { job }])),
  );
  assert.equal(new Set(saved.flat().map((row) => row.id)).size, 10);
  assert.equal(world.tables.leads.length, 10);

  // Another process takes the next id after it was read.
  const real = globalThis.fetch;
  let raced = false;
  t.mock.method(globalThis, "fetch", async (input, init = {}) => {
    if (init.method === "POST" && !raced) {
      raced = true;
      world.tables.leads.push({ id: JSON.parse(init.body)[0].id, job: "other process" });
    }
    return real(input, init);
  });
  await insertWithNewIds("leads", [{ job: "late" }]);
  assert.equal(world.tables.leads.filter((row) => row.job === "other process").length, 1);
  assert.equal(world.tables.leads.filter((row) => row.job === "late").length, 1);
});

test("a quiet job of this worker is not taken for a crashed one", async (t) => {
  const old = "2020-01-01T00:00:00Z";
  const world = setup(t, [
    productJob("mine", "7", { status: "running", updated_at: old }),
    productJob("lost", "8", { status: "running", updated_at: old }),
  ]);
  slots.hold("mine", ["sender:7"]);
  t.after(() => slots.release("mine"));
  assert.equal(await startNextJob(), null);
  assert.deepEqual([world.job("mine").status, world.job("lost").status], ["running", "failed"]);
});

test("a running job of another worker keeps its sender", async (t) => {
  const world = setup(t, [
    productJob("theirs", "random", { status: "running", selected_account_id: "7" }),
    productJob("next", "7"),
  ]);
  assert.equal(await startNextJob(), null);
  assert.equal(world.job("next").status, "pending");
  world.job("theirs").status = "completed";
  await startNextJob().then((run) => {
    world.ready.add("next");
    return run.done;
  });
  assert.equal(world.job("next").status, "completed");
});

test("before the database change, jobs still run one by one", async (t) => {
  const world = setup(t, [productJob("a", "7"), productJob("b", "8")]);
  world.oneJobRule = true;
  const finish = world.start(3);
  await until(() => world.started.length === 1, "one scrape");
  await pause(150);
  assert.deepEqual(world.started, ["a"]);
  await finish();
});

test("a lock keeps order, and giving up does not block the others", async () => {
  const order = [];
  const unlock = await slots.acquireLock("x");
  const gaveUp = slots.acquireLock("x", { checkMs: 5, onWait: () => { throw new Error("stopped"); } });
  const last = slots.withLock("x", () => order.push("last"));
  await assert.rejects(gaveUp, /stopped/);
  order.push("first");
  unlock();
  await last;
  assert.deepEqual(order, ["first", "last"]);
});

test("MAX_PARALLEL_JOBS has a safe default and maximum", (t) => {
  t.after(() => delete process.env.MAX_PARALLEL_JOBS);
  for (const [value, expected] of [[undefined, 3], ["1", 1], ["5", 5], ["500", 10], ["0", 3], ["x", 3]]) {
    if (value === undefined) delete process.env.MAX_PARALLEL_JOBS;
    else process.env.MAX_PARALLEL_JOBS = value;
    assert.equal(slots.parallelJobLimit(), expected);
  }
});
