import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import test from "node:test";

// Nothing here reaches a real service. Logs go to a temporary directory.
const originalDirectory = process.cwd();
const temporaryDirectory = mkdtempSync(path.join(tmpdir(), "follower-reuse-"));
process.chdir(temporaryDirectory);
Object.assign(process.env, {
  SUPABASE_URL: "https://db.example.test",
  SUPABASE_SERVICE_ROLE_SECRET: "test",
  HEYREACH_API_KEY: "test",
  RAPIDAPI_KEY: "test",
  JOB_COMPLETE_WEBHOOK_URL: "https://hook.example.test/",
});
delete process.env.LEAD_REUSE_DAYS;
const { retryFollowerScrapeJob, updateFollowerScrapeJob } = await import("../lib/follower-jobs.js");
const { listFollowerLeadRowsByBatch } = await import("../lib/follower-data.js");
const { mapLinkedInEnrichment } = await import("../lib/linkedin-enrichment.js");
const { runFollowerScrapeJob } = await import("../workflows/follower-scrape-job.js");

test.after(() => {
  process.chdir(originalDirectory);
  rmSync(temporaryDirectory, { recursive: true, force: true });
});

const TABLE = "Leads_autoscrape_followers";
const profile = (name) => ({ success: true, data: { basic_info: { fullname: name } } });
const lead = (name) => ({ firstName: name, profileUrl: `https://www.linkedin.com/in/${name}` });

function saved(id, name, { company_urn = "10", ageDays = 1, status = "success" } = {}) {
  return {
    id, batch: "earlier", company: "Acme", company_urn, linkedin_url: lead(name).profileUrl,
    ...mapLinkedInEnrichment({ rawPayload: profile(name), username: name, status }),
    linkedin_enriched_at: new Date(Date.now() - ageDays * 86_400_000).toISOString(),
  };
}

function setup(t, names, { skipEnrichment = false } = {}) {
  const list = { listId: "5", chunkIndex: 0, searchUrl: "u", leadCount: names.length };
  const job = {
    id: "job", status: "running", phase: "starting", search_url: "u", company: "Acme", company_urn: "10",
    do_not_funnel: false, sender_choice: "7", org_unit_id: "1", selected_account_id: "7", list_id: "5",
    created_at: new Date().toISOString(), stats: { skipEnrichment },
    step_counts: {
      position: { status: "completed", manual: true },
      chunking: { status: "completed", chunks: [{ url: "u" }] },
      scrape: { status: "completed", lists: [list] },
      settle: { status: "completed", lists: [list] },
    },
  };
  const world = { tables: { follower_scrape_jobs: [job], [TABLE]: [] }, job, profiles: [], webhooks: [], saveLimit: Infinity, lookupDown: false };
  const json = (body, status = 200) => new Response(JSON.stringify(body), { status });

  t.mock.method(globalThis, "fetch", async (input, init = {}) => {
    const url = new URL(input);
    if (url.hostname === "hook.example.test") return world.webhooks.push(JSON.parse(init.body)), json({});
    if (url.hostname.endsWith("rapidapi.com")) {
      const name = url.searchParams.get("username");
      world.profiles.push(name);
      return json(profile(name));
    }
    if (url.pathname.endsWith("/GetLeadsFromList")) {
      const { offset, limit } = JSON.parse(init.body);
      return json({ items: names.map(lead).slice(offset, offset + limit), totalCount: names.length });
    }
    assert.equal(url.hostname, "db.example.test", String(url));
    const table = decodeURIComponent(url.pathname.split("/").pop());
    const rows = (world.tables[table] ||= []);
    if (world.lookupDown && url.searchParams.has("linkedin_username")) return json({}, 503);
    if (init.method === "POST") {
      if (rows.length >= world.saveLimit) return json({}, 503);
      for (const row of JSON.parse(init.body)) {
        assert.ok(!rows.some((item) => item.id === row.id), "a saved lead would be overwritten");
        rows.push(row);
      }
      return json([]);
    }
    const found = rows.filter((row) =>
      [...url.searchParams].every(([key, filter]) => {
        if (["select", "order", "limit", "offset", "on_conflict"].includes(key)) return true;
        const [, operator, value] = filter.match(/^(\w+)\.(.*)$/s);
        const actual = String(row[key] ?? "");
        if (operator === "eq") return actual === value;
        if (operator === "gte") return actual >= value;
        return value.slice(1, -1).split(",").map((item) => item.replace(/^"|"$/g, "")).includes(actual);
      }),
    );
    if (init.method === "PATCH") return json(found.map((row) => Object.assign(row, JSON.parse(init.body))));
    if (url.searchParams.get("order") === "id.desc") found.sort((a, b) => b.id - a.id);
    const offset = Number(url.searchParams.get("offset") || 0);
    return json(found.slice(offset, offset + Math.min(1000, Number(url.searchParams.get("limit") || 1000))));
  });
  world.saved = () => world.tables[TABLE].filter((row) => row.batch === "job").map((row) => row.linkedin_username).sort();
  return world;
}

test("a follower job skips people the company has and reuses other profiles", async (t) => {
  const world = setup(t, ["has", "other-company", "product-lead", "outdated", "brand-new"]);
  world.tables[TABLE] = [saved(1, "has"), saved(2, "other-company", { company_urn: "99" }), saved(3, "outdated", { ageDays: 120 })];
  world.tables.Leads_autoscrape = [{ ...saved(1, "product-lead"), product_id: "1" }];
  await runFollowerScrapeJob("job");

  assert.equal(world.job.status, "completed");
  assert.deepEqual(world.profiles.sort(), ["brand-new", "outdated"]);
  assert.deepEqual(world.saved(), ["brand-new", "other-company", "outdated", "product-lead"]);
  const { enrichment, save } = world.job.step_counts;
  assert.deepEqual(
    [enrichment.completed, enrichment.succeeded, enrichment.reused, enrichment.alreadyHad, save.insertedCount],
    [5, 4, 2, 1, 4],
  );
  assert.equal(world.webhooks[0].summary.alreadyHadCount, 1);
});

test("a follower job completes when the company already has everyone", async (t) => {
  const world = setup(t, ["has"]);
  world.tables[TABLE] = [saved(1, "has")];
  await runFollowerScrapeJob("job");
  assert.equal(world.job.status, "completed");
  assert.equal(world.job.step_counts.save.insertedCount, 0);
  assert.deepEqual(world.profiles, []);
});

test("a retried follower job keeps its saved leads and saves nobody twice", async (t) => {
  const names = Array.from({ length: 45 }, (_, index) => `lead-${index}`);
  const world = setup(t, names);
  world.saveLimit = 40;
  await assert.rejects(runFollowerScrapeJob("job"), /503/);
  assert.equal(world.saved().length, 40);

  world.saveLimit = Infinity;
  world.profiles.length = 0;
  await retryFollowerScrapeJob("job");
  await updateFollowerScrapeJob("job", { status: "running" });
  await runFollowerScrapeJob("job");

  assert.deepEqual(world.profiles, names.slice(40));
  assert.deepEqual(world.saved(), [...names].sort());
  const { enrichment, save } = world.job.step_counts;
  assert.deepEqual(
    [enrichment.completed, enrichment.succeeded, enrichment.alreadyHad, save.insertedCount],
    [45, 45, 0, 45],
  );
});

test("without enrichment the company still gets each person once", async (t) => {
  const world = setup(t, ["has", "old", "new"], { skipEnrichment: true });
  world.tables[TABLE] = [saved(1, "has", { status: "skipped" }), saved(2, "old", { ageDays: 400 })];
  await runFollowerScrapeJob("job");
  assert.equal(world.job.status, "completed");
  assert.deepEqual(world.saved(), ["new"]);
  assert.deepEqual(world.profiles, []);
  assert.equal(world.job.step_counts.enrichment.alreadyHad, 2);
  assert.equal(world.job.step_counts.enrichment.skipped, 1);
});

test("a failed lookup does not stop the job, and LEAD_REUSE_DAYS=0 turns skipping off", async (t) => {
  const down = setup(t, ["has"]);
  down.tables[TABLE] = [saved(1, "has")];
  down.lookupDown = true;
  await runFollowerScrapeJob("job");
  assert.deepEqual([down.job.status, down.profiles.length], ["completed", 1]);

  process.env.LEAD_REUSE_DAYS = "0";
  t.after(() => delete process.env.LEAD_REUSE_DAYS);
  const off = setup(t, ["has"]);
  off.tables[TABLE] = [saved(1, "has")];
  await runFollowerScrapeJob("job");
  assert.equal(off.saved().length, 1);
});

test("lists more than one page of saved followers", async (t) => {
  const world = setup(t, []);
  world.tables[TABLE] = Array.from({ length: 1500 }, (_, id) => ({ id, batch: "job" }));
  assert.equal((await listFollowerLeadRowsByBatch("job")).length, 1500);
});
