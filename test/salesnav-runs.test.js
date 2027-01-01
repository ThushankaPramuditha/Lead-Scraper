import assert from "node:assert/strict";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import test from "node:test";

import { openAccounts } from "../lib/salesnav-accounts.js";
import { runSearch } from "../lib/salesnav-run.js";
import { openRuns, overview, runState, startSearch, stopSearch } from "../lib/salesnav-runs.js";

const searchUrl =
  "https://www.linkedin.com/sales/search/people?query=(filters%3AList((type%3AREGION%2Cvalues%3AList((id%3A1%2Ctext%3AX%2CselectionType%3AINCLUDED)))))";

async function setup(t, { account = true } = {}) {
  const directory = await mkdtemp(path.join(tmpdir(), "runs-"));
  t.after(() => rm(directory, { recursive: true, force: true }));
  if (account) {
    await openAccounts(directory).add({ id: "a", name: "A", dailyLimit: 500, ownerAgreed: true });
  }
  const started = [];
  return {
    directory,
    started,
    start: (options) => startSearch(options, { directory, start: (job) => void started.push(job) }),
  };
}

// A GoLogin browser whose page answers like a search with `total` people.
function fakeCapture(total, onPage = () => {}) {
  return ({ whileOpen }) =>
    whileOpen({
      session: { apiUrl: "https://www.linkedin.com/sales-api/x", decorationId: "d", headers: {}, cookie: "c" },
      page: {
        evaluate: async (_action, url) => {
          const start = Number(new URL(url).searchParams.get("start"));
          await onPage(start);
          const elements = Array.from({ length: Math.max(0, Math.min(25, total - start)) }, (_, i) => ({
            entityUrn: `urn:li:fs_salesProfile:(p${start + i},x,y)`,
            firstName: "Ada",
            lastName: "L",
          }));
          return { status: 200, text: JSON.stringify({ paging: { total }, elements }) };
        },
      },
    });
}

const run = async (directory, capture) =>
  runSearch({
    directory,
    searchUrl,
    accounts: await openAccounts(directory).list(),
    parallel: 1,
    maxLeads: Infinity,
    delayMs: 0,
    log: () => {},
    capture,
  });

test("starts a search, shows its progress, and refuses a second one meanwhile", async (t) => {
  const s = await setup(t);
  const key = await s.start({ searchUrl, name: " Engineers ", maxLeads: 100, userEmail: "me" });
  assert.equal(s.started[0].maxLeads, 100);
  assert.equal((await overview(s.directory)).searches[0].state, "starting");
  await assert.rejects(s.start({ key }), { status: 409, message: /is running/ });

  await run(s.directory, fakeCapture(60));
  const { searches, accounts } = await overview(s.directory);
  assert.equal(searches[0].name, "Engineers");
  assert.equal(searches[0].state, "finished");
  assert.equal(searches[0].uniqueLeads, 60);
  assert.deepEqual([searches[0].plan.read, searches[0].plan.results], [60, 60]);
  assert.equal(accounts[0].left, 500 - 60 - 25);
  await assert.rejects(s.start({ searchUrl }), { status: 409, message: /already finished/ });
});

test("a stop ends the run after the current page, and it can continue", async (t) => {
  const s = await setup(t);
  const key = await s.start({ searchUrl });
  await run(
    s.directory,
    fakeCapture(200, async (start) => {
      if (start === 50) {
        await stopSearch(key, s.directory);
        assert.equal((await overview(s.directory)).searches[0].stopping, true);
      }
    }),
  );
  const [stopped] = (await overview(s.directory)).searches;
  assert.equal(stopped.state, "stopped");
  assert.equal(stopped.plan.read, 75);

  // An old stop must not end the next run.
  await new Promise((resolve) => setTimeout(resolve, 20));
  await s.start({ key });
  await run(s.directory, fakeCapture(200));
  const [done] = (await overview(s.directory)).searches;
  assert.deepEqual([done.state, done.uniqueLeads], ["finished", 200]);
});

test("explains what is missing before anything starts", async (t) => {
  const s = await setup(t, { account: false });
  await assert.rejects(s.start({ searchUrl: "https://example.com" }), { status: 400 });
  await assert.rejects(s.start({ searchUrl }), { message: /Add an account/ });
  await openAccounts(s.directory).add({ id: "a", name: "A", dailyLimit: 500, ownerAgreed: true });
  await assert.rejects(s.start({ searchUrl, maxLeads: 3 }), { message: /Maximum leads/ });
  await assert.rejects(s.start({ searchUrl, parallel: 0 }), { message: /Browsers/ });
  await assert.rejects(s.start({ key: "000000000000" }), { status: 404 });
  await assert.rejects(stopSearch("000000000000", s.directory), { status: 404 });
  assert.equal(s.started.length, 0);
});

test("a failure is recorded, and a run whose process is gone is not shown as running", async (t) => {
  const s = await setup(t);
  await s.start({ searchUrl });
  await run(s.directory, async () => {
    throw new Error("proxy is down");
  });
  const [failed] = (await overview(s.directory)).searches;
  assert.equal(failed.state, "failed");
  assert.match(failed.message, /A: proxy is down/);

  const at = (status, extra) => ({ run: { status, startedAt: new Date(0).toISOString(), ...extra } });
  assert.equal(runState(at("running", { pid: 5 }), { alive: () => false }), "interrupted");
  assert.equal(runState(at("running", { pid: 5 }), { alive: () => true }), "running");
  assert.equal(runState(at("starting"), { now: 59_000 }), "starting");
  assert.equal(runState(at("starting"), { now: 61_000 }), "interrupted");
  assert.equal(await openRuns(s.directory).get("ffffffffffff"), null);
});
