import assert from "node:assert/strict";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import test from "node:test";

import { cleanName, openSearchStore, openUsage, toCsv } from "../lib/salesnav-direct-store.js";
import {
  browserFetch,
  createPageReader,
  mapPerson,
  planSearch,
  scrapeSalesNavPages,
  searchedCompanies,
} from "../lib/salesnav-direct.js";

const searchUrl =
  "https://www.linkedin.com/sales/search/people?query=(filters%3AList((type%3AREGION%2Cvalues%3AList((id%3A1%2CselectionType%3AINCLUDED)))))";
const session = {
  apiUrl: "https://www.linkedin.com/sales-api/salesApiLeadSearch?q=searchQuery",
  decorationId: "test.decoration-1",
  headers: { "csrf-token": "token" },
  cookie: "li_at=secret",
};
const person = (id) => ({
  entityUrn: `urn:li:fs_salesProfile:(P${id},NAME_SEARCH,x)`,
  firstName: "Ada",
  lastName: `L${id}`,
});

// A search with `total` people that answers like LinkedIn, in the normalized format.
function fakeLinkedIn(total, replies = {}) {
  const starts = [];
  const fetchImpl = async (url) => {
    const start = Number(new URL(url).searchParams.get("start"));
    const call = starts.push(start);
    if (replies[call]) {
      return replies[call]();
    }
    const people = Array.from({ length: Math.max(0, Math.min(25, total - start)) }, (_, i) =>
      person(start + i),
    );
    return Response.json({
      data: { paging: { total, start }, "*elements": people.map((item) => item.entityUrn) },
      included: [...people].reverse(),
    });
  };
  return { starts, fetchImpl };
}

async function run(linkedIn, options = {}) {
  const leads = [];
  const waits = [];
  const result = await scrapeSalesNavPages({
    readPage: createPageReader({
      session,
      searchUrl,
      fetchImpl: linkedIn.fetchImpl,
      waitImpl: async (ms) => waits.push(ms),
    }),
    searchUrl,
    maxLeads: 2500,
    onPage: async (page) => leads.push(...page.leads),
    ...options,
  });
  return { result, leads, waits };
}

test("reads every page in order and waits between them", async () => {
  const linkedIn = fakeLinkedIn(60);
  const { result, leads, waits } = await run(linkedIn);
  assert.deepEqual(linkedIn.starts, [0, 25, 50]);
  assert.deepEqual(leads.map((lead) => lead.lastName), Array.from({ length: 60 }, (_, i) => `L${i}`));
  assert.deepEqual(waits, [10_000, 10_000]);
  assert.equal(result.done, true);
});

test("stays within maxLeads, resumes, and never goes past 2,500 results", async () => {
  const limited = fakeLinkedIn(9000);
  const { result } = await run(limited, { maxLeads: 60 });
  assert.deepEqual(limited.starts, [0, 25]);
  assert.equal(result.done, false);

  const resumed = fakeLinkedIn(9000);
  const last = await run(resumed, { start: 2450 });
  assert.deepEqual(resumed.starts, [2450, 2475]);
  assert.equal(last.result.done, true);
});

test("stops at once when LinkedIn refuses, without a retry", async () => {
  for (const status of [302, 403, 429, 999]) {
    // Response cannot be built with 999, which LinkedIn really sends.
    const reply = () => ({ status, ok: false, text: async () => "" });
    const linkedIn = fakeLinkedIn(100, { 2: reply });
    await assert.rejects(run(linkedIn), { name: "SalesNavStopError", status, cooldown: true });
    assert.equal(linkedIn.starts.length, 2);
  }

  const page = fakeLinkedIn(100, { 1: () => new Response("<html>check</html>") });
  await assert.rejects(run(page), { name: "SalesNavStopError", cooldown: true });
  const expired = fakeLinkedIn(100, { 1: () => new Response("", { status: 401 }) });
  await assert.rejects(run(expired), { name: "SalesNavStopError", cooldown: false });
});

test("an unexpected empty page is a stop, an empty search is not", async () => {
  const empty = () => Response.json({ paging: { total: 100 }, elements: [] });
  await assert.rejects(run(fakeLinkedIn(100, { 2: empty })), { name: "SalesNavStopError" });
  assert.equal((await run(fakeLinkedIn(0))).result.done, true);
});

test("retries a server error", async () => {
  const linkedIn = fakeLinkedIn(25, { 1: () => new Response("", { status: 503 }) });
  assert.equal((await run(linkedIn)).leads.length, 25);
  assert.deepEqual(linkedIn.starts, [0, 0]);
});

test("requests inside the browser leave the cookie out and report redirects", async (t) => {
  const sent = [];
  t.mock.method(globalThis, "fetch", async (_url, options) => {
    sent.push(options);
    return { type: "opaqueredirect", status: 0, text: async () => "" };
  });
  const page = { evaluate: (action, ...args) => action(...args) };
  await assert.rejects(run({ fetchImpl: browserFetch(page) }), {
    name: "SalesNavStopError",
    status: 302,
  });
  assert.deepEqual(sent.map((options) => options.headers), [{ "csrf-token": "token" }]);
  assert.equal(sent[0].credentials, "include");
});

test("maps a person and keeps unknown values empty", () => {
  const lead = mapPerson({
    ...person(1),
    objectUrn: "urn:li:member:42",
    openLink: true,
    currentPositions: [
      {
        title: "CTO",
        companyName: "Acme",
        companyUrn: "urn:li:fs_salesCompany:77",
        tenureAtPosition: { numYears: 1, numMonths: 2 },
      },
    ],
  });
  assert.equal(lead.profileUrl, "https://www.linkedin.com/in/P1");
  assert.equal(lead.companyUrl, "https://www.linkedin.com/company/77/");
  assert.equal(lead.monthsInRole, 14);
  assert.equal(lead.openProfile, true);
  assert.equal(lead.premium, null);
});

test("uses the current job at the company the search asked for", () => {
  const companies = searchedCompanies(
    "(filters:List((type:CURRENT_COMPANY,values:List((id:urn%3Ali%3Aorganization%3A77,text:Acme%20%28A%29,selectionType:INCLUDED,parent:(id:0)),(text:Other,selectionType:INCLUDED),(id:5,text:No,selectionType:EXCLUDED)))))",
  );
  assert.deepEqual([...companies.ids], ["77"]);
  assert.deepEqual([...companies.names], ["acme (a)", "other"]);

  const title = (...currentPositions) =>
    mapPerson({ ...person(1), currentPositions }, companies).jobTitle;
  const charity = { title: "Volunteer", companyName: "Charity", companyUrn: "x:5" };
  assert.equal(title(charity, { title: "CTO", companyUrn: "urn:li:fs_salesCompany:77" }), "CTO");
  assert.equal(title(charity, { title: "CEO", companyName: "Other" }), "CEO");
  assert.equal(title(charity), "Volunteer");
});

const facets = (sizes) => ({
  filters: [
    {
      singleFilterMetadata: {
        type: "INDUSTRY",
        values: sizes.map(([id, size]) => ({ id, displayValue: `Industry ${id}`, displayCount: size })),
      },
    },
  ],
});

// A search where the industry filters really decide who is in the results.
function filteredLinkedIn(sizes, replies = {}) {
  const queries = [];
  const fetchImpl = async (url) => {
    const query = new URL(url).searchParams.get("query");
    const start = Number(new URL(url).searchParams.get("start"));
    const call = queries.push(query);
    if (replies[call]) {
      return replies[call]();
    }
    const filter = decodeURIComponent(/type:INDUSTRY,(.*)/.exec(query)?.[1] || "");
    const picked = (kind) =>
      [...filter.matchAll(/id:(\w),text:[^)]*?selectionType:(\w+)/g)]
        .filter(([, , type]) => type === kind)
        .map(([, id]) => id);
    const [wanted, unwanted] = [picked("INCLUDED"), picked("EXCLUDED")];
    const kept = Object.entries(sizes).filter(
      ([id]) => (!wanted.length || wanted.includes(id)) && !unwanted.includes(id),
    );
    const ids = kept.flatMap(([id, size]) => Array.from({ length: size }, (_, i) => `${id}${i}`));
    return Response.json({
      paging: { total: ids.length, start },
      elements: ids.slice(start, start + 25).map(person),
      metadata: facets(kept),
    });
  };
  return { queries, fetchImpl };
}

test("splits a big search and reads every person exactly once", async () => {
  const linkedIn = filteredLinkedIn({ B: 2000, C: 2100, D: 1900, E: 2300 });
  const waits = [];
  const readPage = createPageReader({
    session,
    searchUrl,
    fetchImpl: linkedIn.fetchImpl,
    waitImpl: async (ms) => waits.push(ms),
  });
  const plan = await planSearch({ readPage, session, searchUrl });
  assert.equal(plan.total, 8300);
  assert.ok(plan.chunks.length >= 4 && plan.chunks.every((chunk) => chunk.total <= 2400));

  const found = [];
  for (const chunk of plan.chunks) {
    await scrapeSalesNavPages({
      readPage,
      searchUrl: chunk.url,
      maxLeads: 2500,
      onPage: async (page) => found.push(...page.leads.map((lead) => lead.profileId)),
    });
  }
  assert.equal(found.length, 8300);
  assert.equal(new Set(found).size, 8300);
  // Planning requests are paced like all others.
  assert.equal(waits.length, linkedIn.queries.length - 1);
});

test("a small search stays in one part, and planning stops when LinkedIn refuses", async () => {
  const plan = (linkedIn) =>
    planSearch({
      readPage: createPageReader({
        session,
        searchUrl,
        fetchImpl: linkedIn.fetchImpl,
        waitImpl: async () => {},
      }),
      session,
      searchUrl,
    });
  assert.equal((await plan(filteredLinkedIn({ B: 100 }))).chunks.length, 1);

  const refused = filteredLinkedIn(
    { B: 2000, C: 2100 },
    { 2: () => new Response("", { status: 429 }) },
  );
  await assert.rejects(plan(refused), { name: "SalesNavStopError", status: 429 });
  assert.equal(refused.queries.length, 2);
});

test("keeps the daily count, the rest period and the saved leads", async (t) => {
  const directory = await mkdtemp(path.join(tmpdir(), "salesnav-"));
  t.after(() => rm(directory, { recursive: true, force: true }));
  let now = new Date(2027, 0, 1, 12);
  const usage = () => openUsage(directory, "profile", { now: () => now });

  await (await usage()).add({ leads: 25, requests: 1 });
  await (await usage()).add({ leads: 25 });
  assert.equal((await (await usage()).today()).leads, 50);
  await (await usage()).rest("HTTP 429");
  now = new Date(2027, 0, 2, 11);
  const nextDay = await (await usage()).today();
  assert.equal(nextDay.leads, 0);
  assert.ok(nextDay.restUntil);
  now = new Date(2027, 0, 2, 13);
  assert.equal((await (await usage()).today()).restUntil, null);

  const page = { leads: [mapPerson(person(1)), mapPerson(person(2))], nextStart: 25, total: 60, done: false };
  const plan = { total: 60, chunks: [{ url: searchUrl, total: 60, nextStart: 0, done: false }] };
  await (await openSearchStore(directory, "q")).savePage(plan, plan.chunks[0], page);
  const reopened = await openSearchStore(directory, "q");
  await reopened.savePage(plan, plan.chunks[0], page);
  assert.equal((await reopened.plan()).chunks[0].nextStart, 25);
  assert.equal((await reopened.exportCsv()).leads.length, 2);

  const locked = await openSearchStore(directory, "q", {
    writeCsv: async (file, ...rest) => {
      if (file === reopened.csvFile) {
        throw Object.assign(new Error("locked"), { code: "EBUSY" });
      }
      return writeFile(file, ...rest);
    },
  });
  const { file } = await locked.exportCsv();
  assert.notEqual(file, reopened.csvFile);
  assert.equal(await readFile(file, "utf8"), await readFile(reopened.csvFile, "utf8"));
});

test("the CSV cannot run formulas", () => {
  assert.equal(toCsv([{ a: '=1+1,"x"' }]), '\uFEFFa\r\n"\'=1+1,""x"""\r\n');
});

test("cleans names without damaging real ones", () => {
  const cases = {
    "☁Norman": "Norman",
    "Owens (he/him)": "Owens",
    "Basit, PMP®, MIEI": "Basit",
    "👩🏽‍💻 Ana": "Ana",
    "Kawaljit KC.": "Kawaljit KC.",
    "H.": "H.",
    "O`Brien-Smith": "O'Brien-Smith",
    "José María": "José María",
    "නිමල්": "නිමල්",
    "ශ්‍රී": "ශ්‍රී",
    "(Sam)": "(Sam)",
    "⭐": "⭐",
  };
  for (const [name, expected] of Object.entries(cases)) {
    assert.equal(cleanName(name), expected);
  }
  assert.equal(cleanName(null), null);
});
