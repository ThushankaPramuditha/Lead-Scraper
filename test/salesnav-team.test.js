import assert from "node:assert/strict";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import test from "node:test";

import { openAccounts } from "../lib/salesnav-accounts.js";
import { holdRun, openSearchStore, openUsage } from "../lib/salesnav-direct-store.js";
import { createPageReader } from "../lib/salesnav-direct.js";
import { estimate } from "../lib/salesnav-plan.js";
import { choosePart, runTeam } from "../lib/salesnav-team.js";

const urlOf = (part) =>
  `https://www.linkedin.com/sales/search/people?query=(filters%3AList((type%3AINDUSTRY%2Cvalues%3AList((id%3A${part}%2Ctext%3AP%2CselectionType%3AINCLUDED)))))`;
const session = {
  apiUrl: "https://www.linkedin.com/sales-api/salesApiLeadSearch",
  decorationId: "d-1",
  headers: {},
  cookie: "c",
};

async function setup(t, { sizes, accounts, refuse = {}, saved = true }) {
  const directory = await mkdtemp(path.join(tmpdir(), "team-"));
  t.after(() => rm(directory, { recursive: true, force: true }));
  const store = await openSearchStore(directory, "q");
  const usageOf = (account) => openUsage(directory, account.id);
  const requests = []; // [account, part, start]
  const opened = [];
  let open = 0;
  let mostOpen = 0;

  if (saved) {
    await store.savePlan({
      total: sizes.reduce((sum, size) => sum + size, 0),
      chunks: sizes.map((total, part) => ({ url: urlOf(part), total, nextStart: 0, done: false })),
    });
  }

  const openSession = async (account, use) => {
    opened.push(account.id);
    open += 1;
    mostOpen = Math.max(mostOpen, open);
    let calls = 0;
    const fetchImpl = async (url) => {
      calls += 1;
      const query = new URL(url).searchParams.get("query");
      const part = Number(/id:(\d+)/.exec(query)[1]);
      const start = Number(new URL(url).searchParams.get("start"));
      requests.push([account.id, part, start]);
      await new Promise((resolve) => setImmediate(resolve));
      if (refuse[account.id] === calls) {
        return new Response("", { status: 429 });
      }
      const count = Math.max(0, Math.min(25, sizes[part] - start));
      return Response.json({
        paging: { total: sizes[part] },
        elements: Array.from({ length: count }, (_, i) => ({
          entityUrn: `urn:li:fs_salesProfile:(p${part}-${start + i},x,y)`,
          firstName: "A",
          lastName: "B",
        })),
      });
    };
    try {
      await use({
        session,
        readPage: createPageReader({ session, searchUrl: urlOf(0), fetchImpl, waitImpl: async () => {} }),
      });
    } finally {
      open -= 1;
    }
  };
  const run = (options = {}) =>
    runTeam({ accounts, usageOf, store, searchUrl: urlOf(0), openSession, ...options });
  return { run, store, usageOf, requests, opened, directory, mostOpen: () => mostOpen };
}

const team = (count, dailyLimit = 2500) =>
  Array.from({ length: count }, (_, i) => ({ id: `a${i + 1}`, name: `A${i + 1}`, dailyLimit }));

test("accounts share the parts, and everyone is read once by one account per part", async (t) => {
  const sizes = [2400, 1900, 800, 300, 60];
  const s = await setup(t, { sizes, accounts: team(3) });
  const result = await s.run();
  assert.equal(result.read, 5460);
  assert.equal((await s.store.leads()).length, 5460);
  assert.ok(result.plan.chunks.every((chunk) => chunk.done));
  assert.equal(new Set(s.requests.map(([, part, start]) => `${part}:${start}`)).size, s.requests.length);
  for (const part of sizes.keys()) {
    assert.equal(new Set(s.requests.filter((r) => r[1] === part).map((r) => r[0])).size, 1);
  }
  assert.equal(new Set(s.opened).size, 3);
});

test("no account passes its own limit, and the next day continues", async (t) => {
  const accounts = [...team(1, 500), { id: "small", name: "Small", dailyLimit: 110 }];
  const s = await setup(t, { sizes: [1000, 900], accounts });
  assert.equal((await s.run()).read, 600);
  assert.equal((await (await s.usageOf(accounts[0])).today()).leads, 500);
  assert.equal((await (await s.usageOf(accounts[1])).today()).leads, 100);
  const again = await s.run();
  assert.equal(again.read, 0);
  assert.equal(again.accountsReady, 0);
});

test("a new account joins, and a removed account's part starts over", async (t) => {
  const s = await setup(t, { sizes: [1000, 900], accounts: team(1, 500) });
  await s.run();
  const [old, added] = team(2);
  const joined = await s.run({ accounts: [{ ...old, dailyLimit: 500 }, added] });
  assert.deepEqual(joined.plan.chunks.map((chunk) => [chunk.account, chunk.done]), [
    ["a1", false],
    ["a2", true],
  ]);
  const removed = await s.run({ accounts: [added] });
  assert.ok(removed.plan.chunks.every((chunk) => chunk.done));
  assert.equal((await s.store.leads()).length, 1900);
});

test("one warning rests that account; a second one stops everyone", async (t) => {
  const one = await setup(t, { sizes: [500, 400], accounts: team(2), refuse: { a1: 3 } });
  const first = await one.run();
  assert.equal(first.stoppedAll, false);
  assert.ok((await (await one.usageOf({ id: "a1" })).today()).restUntil);
  assert.equal(first.plan.chunks.filter((chunk) => chunk.done).length, 1);

  const two = await setup(t, {
    sizes: [2000, 2000, 2000, 2000],
    accounts: team(4),
    refuse: { a1: 2, a2: 2 },
  });
  const second = await two.run({ parallel: 3 });
  assert.equal(second.stoppedAll, true);
  assert.ok(second.read < 200);
  assert.ok(!two.opened.includes("a4"));
});

test("a security check while opening counts as a warning, and its part is free again", async (t) => {
  const s = await setup(t, { sizes: [100], accounts: team(1) });
  const result = await s.run({
    openSession: async () => {
      throw new Error("not logged in to LinkedIn (https://www.linkedin.com/checkpoint/x)");
    },
  });
  assert.ok((await (await s.usageOf({ id: "a1" })).today()).restUntil);
  assert.equal(result.plan.chunks[0].account, undefined);
});

test("keeps to the number of browsers and to --max over all accounts", async (t) => {
  const s = await setup(t, { sizes: Array(8).fill(200), accounts: team(8, 200) });
  assert.equal((await s.run({ parallel: 2, maxLeads: 730 })).read, 725);
  assert.ok(s.mostOpen() <= 2);
});

test("the first account plans, its requests count, and a failed plan stops the run", async (t) => {
  const s = await setup(t, { sizes: [100], accounts: team(3), saved: false });
  assert.equal((await s.run()).read, 100);
  const used = await Promise.all(team(3).map(async (a) => (await (await s.usageOf(a)).today()).leads));
  assert.equal(used.reduce((sum, leads) => sum + leads, 0), 125);

  const failed = await setup(t, { sizes: [100], accounts: team(3), saved: false, refuse: { a1: 1 } });
  assert.equal((await failed.run()).plan, null);
  assert.deepEqual(failed.opened, ["a1"]);
});

test("chooses its own part, then the largest that fits today", () => {
  const plan = { chunks: [{ total: 2000, nextStart: 0 }, { total: 300, nextStart: 0 }, { total: 90, nextStart: 50, account: "b" }] };
  const known = new Set(["a", "b"]);
  assert.equal(choosePart(plan, "b", 2500, known).total, 90);
  assert.equal(choosePart(plan, "a", 2500, known).total, 2000);
  assert.equal(choosePart(plan, "a", 400, known).total, 300);
  assert.equal(choosePart(plan, "a", 100, known).total, 2000);
  assert.deepEqual(estimate(plan, [{ account: { dailyLimit: 1000 }, left: 400 }]), {
    left: 2340,
    perDay: 1000,
    minimumDays: 3,
    accountsForOneDay: 1,
  });
  // 3,900 leads fit in two accounts by number, but not as three whole parts.
  const thirds = { chunks: [1300, 1300, 1300].map((total) => ({ total, nextStart: 0 })) };
  assert.equal(estimate(thirds, []).accountsForOneDay, 3);
  assert.equal(estimate(thirds, []).minimumDays, null);
  const many = Array.from({ length: 9 }, () => ({ account: { dailyLimit: 500 } }));
  assert.equal(estimate(thirds, many).minimumDays, 3);
});

test("accounts need the owner's agreement and a limit of at most 2,500", async (t) => {
  const { directory } = await setup(t, { sizes: [], accounts: [] });
  const accounts = openAccounts(directory);
  await assert.rejects(accounts.add({ id: "a", name: "A" }), /must agree/);
  await assert.rejects(accounts.add({ id: "a", name: "A", dailyLimit: 2501, ownerAgreed: true }), /limit/);
  await accounts.add({ id: "a", name: "A", ownerAgreed: true });
  await accounts.add({ id: "a", name: "A", dailyLimit: 500, ownerAgreed: true });
  assert.deepEqual((await accounts.list()).map((a) => [a.id, a.dailyLimit]), [["a", 500]]);
  assert.equal(await accounts.remove("a"), true);
  assert.deepEqual(await accounts.list(), []);
});

test("only one run at a time, and a crashed run does not block the next", async (t) => {
  const { directory } = await setup(t, { sizes: [], accounts: [] });
  const end = await holdRun(directory);
  await assert.rejects(holdRun(directory), /already running/);
  await end();
  await writeFile(path.join(directory, "run.lock"), "999999999");
  await (await holdRun(directory))();
});
