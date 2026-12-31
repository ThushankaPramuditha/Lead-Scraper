import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import test from "node:test";

// Nothing here reaches a real service: every request goes to the fakes below.
// Job logs are written to the working directory, so use a temporary one.
const originalDirectory = process.cwd();
const temporaryDirectory = mkdtempSync(path.join(tmpdir(), "lead-reuse-"));
process.chdir(temporaryDirectory);
Object.assign(process.env, {
  SUPABASE_URL: "https://db.example.test",
  SUPABASE_SERVICE_ROLE_SECRET: "test",
  HEYREACH_EMAIL: "test",
  HEYREACH_PASSWORD: "test",
  HEYREACH_API_KEY: "test",
  RAPIDAPI_KEY: "test",
  JOB_COMPLETE_WEBHOOK_URL: "https://hook.example.test/",
});
delete process.env.LOCAL_TEST_MODE;
delete process.env.LEAD_REUSE_DAYS;

const jobs = await import("../lib/jobs.js");
const data = await import("../lib/data.js");
const { ENRICHMENT_COLUMNS } = data;
const { mapLinkedInEnrichment } = await import("../lib/linkedin-enrichment.js");
const weekly = await import("../lib/weekly-searches.js");
const { runScrapeJob } = await import("../workflows/scrape-job.js");

test.after(() => {
  process.chdir(originalDirectory);
  rmSync(temporaryDirectory, { recursive: true, force: true });
});

const PREMIUM = "Leads_autoscrape";
const NON_PREMIUM = "Leads_autoscrape_nonpremium";
const PAGE_CAP = 1000;

function matches(row, column, filter) {
  const [, operator, value] = filter.match(/^(\w+)\.(.*)$/s);
  const actual = String(row[column] ?? "");
  if (operator === "eq") return actual === value;
  if (operator === "lte") return Date.parse(actual) <= Date.parse(value);
  if (operator === "gte") return Date.parse(actual) >= Date.parse(value);
  assert.equal(operator, "in");
  return value.slice(1, -1).split(",").map((item) => item.replace(/^"|"$/g, "")).includes(actual);
}

function setup(t) {
  const world = {
    tables: { "PeerAnalyst Links": [{ "Product ID": "1", "Product Name": "Acme" }] },
    lists: [], // leads returned by each new Heyreach scrape
    scrapes: 0,
    profiles: [], // usernames paid for
    webhooks: [],
    brokenProfiles: new Set(),
    country: () => "US",
    onProfile: () => {},
  };
  const json = (body, status = 200, headers = {}) =>
    new Response(JSON.stringify(body), { status, headers });

  function database(url, init) {
    const table = decodeURIComponent(url.pathname.split("/").pop());
    const rows = (world.tables[table] ||= []);
    const reserved = ["select", "order", "limit", "offset", "on_conflict"];
    const filters = [...url.searchParams].filter(([key]) => !reserved.includes(key));
    const found = rows.filter((row) => filters.every(([key, value]) => matches(row, key, value)));
    const body = init.body ? JSON.parse(init.body) : null;

    if (init.method === "POST") {
      const keys = Object.keys(body[0]).sort().join();
      for (const row of body) {
        assert.equal(Object.keys(row).sort().join(), keys, "bulk rows need equal keys");
        if (table === "weekly_searches") {
          if (rows.some((item) => item.dedupe_key === row.dedupe_key)) {
            return json({ message: "duplicate key value" }, 409);
          }
          Object.assign(row, { id: `weekly-${rows.length + 1}`, enabled: true, last_job_id: null });
        }
        if (table === "scrape_jobs" && rows.some((item) => item.id === row.id)) {
          return json({ message: 'duplicate key value violates unique constraint "scrape_jobs_pkey"' }, 409);
        }
        const existing = rows.find((item) => item.id === row.id);
        assert.ok(!existing, `id ${row.id} in ${table} would be overwritten`);
        rows.push(row);
      }
      return json(body, 201);
    }
    if (init.method === "PATCH") return json(found.map((row) => Object.assign(row, body)));
    if (init.method === "DELETE") {
      assert.ok(filters.length);
      world.tables[table] = rows.filter((row) => !found.includes(row));
      return new Response(null, { status: 204 });
    }

    const [column, direction] = (url.searchParams.get("order") || "id.asc").split(".");
    const sorted = found.toSorted((a, b) => (a[column] > b[column] ? 1 : -1));
    if (direction === "desc") sorted.reverse();
    const offset = Number(url.searchParams.get("offset") || 0);
    const limit = Math.min(Number(url.searchParams.get("limit") || PAGE_CAP), PAGE_CAP);
    return json(sorted.slice(offset, offset + limit));
  }

  t.mock.method(globalThis, "fetch", async (input, init = {}) => {
    const url = new URL(input);
    if (url.hostname === "db.example.test") return database(url, init);
    if (url.hostname === "hook.example.test") {
      world.webhooks.push(JSON.parse(init.body));
      return json({});
    }
    if (url.hostname.endsWith("rapidapi.com")) {
      const username = url.searchParams.get("username");
      world.profiles.push(username);
      world.onProfile(username);
      return world.brokenProfiles.has(username)
        ? json({ success: false, message: "Profile unavailable" })
        : json(profile(username, world.country(username)));
    }
    assert.equal(url.hostname, "api.heyreach.io");
    const action = url.pathname.split("/").pop();
    if (action === "Authenticate") return json({ result: { accessToken: "token" } });
    if (action === "GetLinkedInAccountsForTennant") {
      return json({
        result: [{
          id: 7, hasNavigator: true, isValidNavigator: true,
          connectionRequestCooldown: false, hasProxyIssue: false,
        }],
      });
    }
    if (action === "CreateLinkedInSalesNavigatorLeadsSearch") {
      world.scrapes += 1;
      return json({ result: { id: world.scrapes } });
    }
    if (action === "GetPaginatedLists") {
      const items = world.lists.map((leads, index) => ({
        id: index + 1,
        count: leads.length,
        search: { currentResults: leads.length, totalResults: leads.length, searchStatus: 2 },
      }));
      return json({ result: { items, totalCount: items.length } });
    }
    assert.equal(action, "GetLeadsFromList");
    const { listId, offset, limit } = JSON.parse(init.body);
    const leads = world.lists[Number(listId) - 1];
    return json({ items: leads.slice(offset, offset + limit), totalCount: leads.length });
  });

  world.rows = () => [...(world.tables[PREMIUM] || []), ...(world.tables[NON_PREMIUM] || [])];
  world.job = (id) => world.tables.scrape_jobs.find((job) => job.id === id);
  world.queue = () =>
    jobs.createScrapeJob({
      searchUrl: "https://www.linkedin.com/sales/search/people?query=test",
      productId: "1",
      senderChoice: "random",
      orgUnitId: "1",
    });
  // The worker claims a job before it runs it.
  world.run = async (id) => {
    assert.ok(await jobs.claimScrapeJobForRun(id));
    return runScrapeJob(id);
  };
  return world;
}

function profile(username, countryCode = "US") {
  return {
    success: true,
    data: { basic_info: { fullname: username, location: { country_code: countryCode } } },
  };
}

function lead(username) {
  return {
    firstName: username,
    lastName: "Test",
    profileUrl: `https://www.linkedin.com/in/${username}`,
    position: "Engineer",
  };
}

function savedLead(id, username, { productId = "1", ageDays = 1, status = "success" } = {}) {
  return {
    ...data.buildLeadBaseRow({
      lead: lead(username),
      product: { productId, productName: "Acme" },
      id,
      batch: "earlier-job",
    }),
    ...mapLinkedInEnrichment({ rawPayload: profile(username), username, status }),
    linkedin_enriched_at: new Date(Date.now() - ageDays * 86_400_000).toISOString(),
    lead_score: 50,
  };
}

test("enrichment always fills exactly the columns that reuse copies", () => {
  const mapped = mapLinkedInEnrichment({ rawPayload: profile("ada"), username: "ada" });
  assert.deepEqual(Object.keys(mapped).sort(), [...ENRICHMENT_COLUMNS].sort());
});

test("skips leads the product has, reuses other profiles, enriches the rest", async (t) => {
  const world = setup(t);
  world.tables[PREMIUM] = [
    savedLead(1, "same-product"),
    savedLead(2, "other-product", { productId: "2" }),
    savedLead(3, "outdated", { ageDays: 120 }),
    savedLead(4, "failed-before", { status: "failed" }),
  ];
  world.lists = [
    ["same-product", "other-product", "outdated", "failed-before", "brand-new"].map(lead),
  ];
  const { id } = await world.queue();
  await world.run(id);

  assert.deepEqual(world.profiles.sort(), ["brand-new", "failed-before", "outdated"]);
  const saved = world.rows().filter((row) => row.batch === id);
  assert.deepEqual(
    saved.map((row) => row.linkedin_username).sort(),
    ["brand-new", "failed-before", "other-product", "outdated"],
  );
  assert.ok(saved.every((row) => row.product_id === "1" && Number.isInteger(row.lead_score)));
  const { status, step_counts: steps } = world.job(id);
  assert.equal(status, "completed");
  assert.equal(steps.enrichment.alreadyHad, 1);
  assert.equal(steps.enrichment.reused, 1);
  assert.equal(steps.enrichment.succeeded, 4);
  assert.equal(steps.enrichment.completed, 5);
  assert.equal(steps.save.insertedCount, 4);
  assert.equal(world.webhooks[0].summary.alreadyHadCount, 1);
});

test("completes when every lead is already saved, and LEAD_REUSE_DAYS=0 turns it off", async (t) => {
  const world = setup(t);
  world.tables[PREMIUM] = [savedLead(1, "ada")];
  world.lists = [[lead("ada")], [lead("ada")]];
  const first = await world.queue();
  await world.run(first.id);
  assert.equal(world.job(first.id).status, "completed");
  assert.equal(world.job(first.id).step_counts.save.insertedCount, 0);
  assert.deepEqual(world.profiles, []);

  process.env.LEAD_REUSE_DAYS = "0";
  t.after(() => delete process.env.LEAD_REUSE_DAYS);
  const second = await world.queue();
  await world.run(second.id);
  assert.deepEqual(world.profiles, ["ada"]);
  assert.equal(world.job(second.id).step_counts.save.insertedCount, 1);
});

test("a retry keeps the finished list and saved leads", async (t) => {
  const world = setup(t);
  const names = Array.from({ length: 45 }, (_, index) => `lead-${index}`);
  world.lists = [names.map(lead)];
  const { id } = await world.queue();
  const insert = globalThis.fetch;
  // The database fails after the first 40 leads were saved.
  t.mock.method(globalThis, "fetch", async (input, init = {}) => {
    if (init.method === "POST" && String(input).includes(PREMIUM) && world.rows().length === 40) {
      return new Response("down", { status: 503 });
    }
    return insert(input, init);
  });
  await assert.rejects(world.run(id), /503/);
  assert.equal(world.job(id).status, "failed");
  assert.equal(world.rows().length, 40);
  await assert.rejects(jobs.queueFailedEnrichments(id));

  globalThis.fetch = insert;
  world.profiles.length = 0;
  await jobs.retryScrapeJob(id);
  await assert.rejects(jobs.retryScrapeJob(id), /Only failed or stopped/);
  await world.run(id);

  assert.equal(world.scrapes, 1, "no second Heyreach search");
  assert.deepEqual(world.profiles, names.slice(40));
  assert.deepEqual(world.rows().map((row) => row.linkedin_username).sort(), [...names].sort());
  const { status, error_message: error, step_counts: steps } = world.job(id);
  assert.equal(status, "completed");
  assert.equal(error, null);
  assert.equal(steps.settle.status, "completed");
  assert.equal(steps.enrichment.completed, 45);
  assert.equal(steps.enrichment.succeeded, 45);
  assert.equal(steps.enrichment.alreadyHad, 0);
  assert.equal(steps.save.insertedCount, 45);
  assert.equal(steps.save.leadScoreSummary.count, 45);
});

test("a retried chunked job scrapes only the chunks that did not finish", async (t) => {
  const world = setup(t);
  world.lists = [[lead("one")], [lead("two")]];
  world.scrapes = 1; // list 1 was finished before the failure
  const { id } = await world.queue();
  const chunks = [1, 2].map((number) => ({ chunk: number, total: 1, url: `u${number}` }));
  Object.assign(world.job(id), {
    status: "failed",
    stats: {
      chunkSalesNav: true,
      goLoginProfile: { id: "x" },
      chunkLists: [{ listId: "1", chunkIndex: 0, leadCount: 1, selectedAccountId: "7" }],
    },
    step_counts: { chunking: { status: "completed", chunks } },
  });
  // The safety pause before the next chunk stays in place; only its clock is skipped.
  const pauses = [];
  const realSetTimeout = globalThis.setTimeout;
  t.mock.method(globalThis, "setTimeout", (callback, delay, ...rest) => {
    pauses.push(delay);
    return realSetTimeout(callback, 0, ...rest);
  });
  await jobs.retryScrapeJob(id);
  assert.equal(world.job(id).status, "chunk_pending");
  await world.run(id);

  assert.equal(world.scrapes, 2);
  assert.ok(pauses.reduce((sum, delay) => sum + (delay || 0), 0) >= 5 * 60_000);
  assert.deepEqual(world.rows().map((row) => row.linkedin_username).sort(), ["one", "two"]);
  assert.equal(world.job(id).step_counts.settle.lists.length, 2);
});

test("failed enrichments are unscored, then re-run on their own", async (t) => {
  const world = setup(t);
  world.lists = [["good", "to-us", "to-india", "still-broken"].map(lead)];
  world.country = (username) => (username === "to-india" ? "IN" : "US");
  world.brokenProfiles = new Set(["to-us", "to-india", "still-broken"]);
  const { id } = await world.queue();
  await world.run(id);

  const find = (username) => world.rows().find((row) => row.linkedin_username === username);
  assert.equal(find("to-us").lead_score, null);
  assert.equal(world.job(id).step_counts.save.leadScoreSummary.count, 1);
  assert.equal((await data.listLeadRowsByBatch(id)).filter((row) => row.leadScore === null).length, 3);

  world.brokenProfiles = new Set(["still-broken"]);
  world.profiles.length = 0;
  await jobs.queueFailedEnrichments(id);
  await world.run(id);

  assert.deepEqual(world.profiles.sort(), ["still-broken", "to-india", "to-us"]);
  assert.equal(world.scrapes, 1);
  assert.equal(world.rows().length, 4, "no lead lost or duplicated");
  assert.ok(world.tables[PREMIUM].includes(find("to-us")), "moved to the premium table");
  assert.ok(world.tables[NON_PREMIUM].includes(find("to-india")));
  assert.equal(find("to-us").first_name, "to-us");
  assert.equal(find("to-us").batch, id);
  assert.ok(Number.isInteger(find("to-us").lead_score));
  assert.equal(find("still-broken").lead_score, null);
  const { status, stats, step_counts: steps, webhook_status: webhook } = world.job(id);
  assert.equal(status, "completed");
  assert.equal(webhook, "completed");
  assert.deepEqual([stats.reenrich.attempted, stats.reenrich.recovered], [3, 2]);
  assert.deepEqual([steps.enrichment.succeeded, steps.enrichment.failed], [3, 1]);
  assert.deepEqual([steps.save.premiumInsertedCount, steps.save.nonPremiumInsertedCount], [2, 2]);
  assert.equal(world.webhooks.length, 1, "n8n is not told twice");
});

test("stopping a re-run leaves the finished job completed", async (t) => {
  const world = setup(t);
  world.lists = [Array.from({ length: 21 }, (_, index) => lead(`p${index}`))];
  world.brokenProfiles = new Set(world.lists[0].map((item) => item.firstName));
  const { id } = await world.queue();
  await world.run(id);
  world.brokenProfiles.clear();
  world.onProfile = () => {
    Object.assign(world.job(id), { status: "cancelled", webhook_status: "cancelled" });
  };
  await jobs.queueFailedEnrichments(id);
  await world.run(id);

  assert.equal(world.job(id).status, "completed");
  assert.equal(world.job(id).webhook_status, "completed");
  assert.equal(world.job(id).stats.reenrich.status, "cancelled");
  assert.equal(world.job(id).step_counts.enrichment.failed, 1);
  assert.equal(world.rows().length, 21);
});

test("lists every saved lead when a job has more than one page", async (t) => {
  const world = setup(t);
  world.tables[PREMIUM] = Array.from({ length: 2300 }, (_, index) => ({ id: index, batch: "big" }));
  assert.equal((await data.listLeadExportRowsByBatch("big")).length, 2300);
  assert.equal((await data.listLeadRowsByBatch("big")).length, 2300);
});

const WEEK = 7 * 86_400_000;

async function weeklySetup(t) {
  const world = setup(t);
  const first = await world.queue();
  const search = await weekly.createWeeklySearch(first.id, { id: null, email: "a@example.test" });
  world.job(first.id).status = "completed";
  world.search = () => world.tables.weekly_searches[0];
  world.makeDue = (ago = 1000) => {
    world.search().next_run_at = new Date(Date.now() - ago).toISOString();
  };
  return { world, first, search };
}

test("a weekly run delivers only people the product never had", async (t) => {
  const { world } = await weeklySetup(t);
  world.tables[PREMIUM] = [
    savedLead(1, "recent"),
    savedLead(2, "very-old", { ageDays: 400 }),
    savedLead(3, "failed-before", { status: "failed" }),
    savedLead(4, "other-product", { productId: "2" }),
    { ...savedLead(5, "ignored"), linkedin_username: null, linkedin_url: "https://www.linkedin.com/sales/lead/9" },
  ];
  world.lists = [[
    ...["recent", "very-old", "failed-before", "other-product", "brand-new"].map(lead),
    { ...lead("x"), profileUrl: "https://www.linkedin.com/sales/lead/9" },
  ]];
  process.env.LEAD_REUSE_DAYS = "0"; // Must not turn this rule off.
  t.after(() => delete process.env.LEAD_REUSE_DAYS);

  assert.equal(await weekly.queueDueWeeklySearches(), 0, "not due for a week");
  world.makeDue();
  assert.equal(await weekly.queueDueWeeklySearches(), 1);
  const id = world.search().last_job_id;
  await world.run(id);

  assert.equal(world.job(id).status, "completed");
  assert.deepEqual(
    world.rows().filter((row) => row.batch === id).map((row) => row.linkedin_username).sort(),
    ["brand-new", "other-product"],
  );
  assert.equal(world.job(id).step_counts.enrichment.alreadyHad, 4);
  assert.equal((await weekly.listWeeklySearches())[0].lastJob.savedCount, 2);
});

test("a weekly run stops instead of saving people twice when the check fails", async (t) => {
  const { world } = await weeklySetup(t);
  world.lists = [[lead("ada")]];
  world.makeDue();
  await weekly.queueDueWeeklySearches();
  const id = world.search().last_job_id;
  const real = globalThis.fetch;
  t.mock.method(globalThis, "fetch", async (input, init = {}) =>
    String(input).includes("select=linkedin_username") ? new Response("down", { status: 503 }) : real(input, init),
  );
  await assert.rejects(world.run(id), /503/);
  assert.equal(world.job(id).status, "failed");
  assert.equal(world.rows().length, 0);
});

test("one week is queued once, after the previous run, without catching up", async (t) => {
  const { world, first } = await weeklySetup(t);
  await assert.rejects(weekly.createWeeklySearch(first.id), /already repeats/);
  world.makeDue(3 * WEEK + 1000);
  const due = world.search().next_run_at;
  assert.equal(await weekly.queueDueWeeklySearches(), 1);
  const next = Date.parse(world.search().next_run_at);
  assert.equal(next, Date.parse(due) + 4 * WEEK, "same weekday and time, missed weeks skipped");
  assert.equal(world.tables.scrape_jobs.length, 2);

  // A crash after the job was created, before the search moved on.
  Object.assign(world.search(), { next_run_at: due, last_job_id: null });
  await weekly.queueDueWeeklySearches();
  assert.equal(world.tables.scrape_jobs.length, 2);
  assert.equal(Date.parse(world.search().next_run_at), next);

  world.makeDue();
  assert.equal(await weekly.queueDueWeeklySearches(), 0, "previous run is still waiting");
  world.job(world.search().last_job_id).status = "failed";
  assert.equal(await weekly.queueDueWeeklySearches(), 1);
});

test("weekly searches can be paused, resumed, run now and removed", async (t) => {
  const { world, search } = await weeklySetup(t);
  await weekly.changeWeeklySearch(search.id, "pause");
  world.makeDue();
  assert.equal(await weekly.queueDueWeeklySearches(), 0);
  await weekly.changeWeeklySearch(search.id, "resume");
  assert.equal(await weekly.queueDueWeeklySearches(), 0, "resuming does not start a scrape");
  await weekly.changeWeeklySearch(search.id, "run-now");
  world.tables["PeerAnalyst Links"] = [];
  assert.equal(await weekly.queueDueWeeklySearches(), 0);
  assert.match(world.search().last_error, /not found/);
  world.tables["PeerAnalyst Links"] = [{ "Product ID": "1", "Product Name": "Acme" }];
  assert.equal(await weekly.queueDueWeeklySearches(), 1);
  assert.equal(world.search().last_error, null);
  await weekly.deleteWeeklySearch(search.id);
  assert.equal(world.tables.weekly_searches.length, 0);
});
