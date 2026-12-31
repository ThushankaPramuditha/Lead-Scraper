import assert from "node:assert/strict";
import test from "node:test";

process.env.SUPABASE_URL = "https://db.example.test";
process.env.SUPABASE_SERVICE_ROLE_SECRET = "test";
const { exportLeadsCsv, listLeads, trackLeads } = await import("../lib/leads.js");

function fakeDatabase(t, total, { pastEnd = 416 } = {}) {
  const requests = [];
  t.mock.method(globalThis, "fetch", async (input, init = {}) => {
    const url = new URL(input);
    requests.push({ params: url.searchParams, body: init.body && JSON.parse(init.body) });
    const offset = Number(url.searchParams.get("offset"));
    if (offset >= total && offset > 0 && pastEnd === 416) return new Response("{}", { status: 416 });
    const rows = Array.from({ length: Math.max(0, Math.min(50, total - offset)) }, (_, index) => ({
      source_table: "a", id: offset + index, kind: "product",
    }));
    return new Response(JSON.stringify(rows), { headers: { "content-range": `*/${total}` } });
  });
  return requests;
}

for (const pastEnd of [416, 200]) {
  test(`shows the last page when the list became shorter (HTTP ${pastEnd})`, async (t) => {
    const requests = fakeDatabase(t, 100, { pastEnd });
    const result = await listLeads({ page: 9000 });
    assert.equal(result.page, 2);
    assert.equal(result.items.length, 50);
    assert.equal(requests.length, 3);
    assert.equal((await listLeads({ page: 3 })).page, 2);
  });
}

test("an empty list stays on the first page", async (t) => {
  fakeDatabase(t, 0);
  assert.deepEqual(await listLeads({ page: 4 }), { items: [], totalCount: 0, page: 1 });
});

test("search words are matched literally", async (t) => {
  const requests = fakeDatabase(t, 1);
  await listLeads({ search: " 100%_a  b*c " });
  assert.deepEqual(requests[0].params.getAll("search_text"), ["ilike.*100\\%\\_a*", "ilike.*bc*"]);
});

test("a change leaves the other tracking fields alone", async (t) => {
  const requests = fakeDatabase(t, 1);
  await trackLeads(["ada", "ada"], { ownerEmail: null }, { email: "me@example.test" });
  assert.equal(requests[0].body.length, 1);
  assert.deepEqual(Object.keys(requests[0].body[0]).sort(), ["owner_email", "person_key", "updated_at"]);
});

test("the CSV has every page and is safe to open in Excel", async (t) => {
  const requests = [];
  const row = (id) => ({
    source_table: "a", id, kind: "product", linkedin_enrichment_status: "success",
    full_name: id === 0 ? '=HYPERLINK("http://x")' : "Zoë, Jr.", job_title: 'The "Boss"\nCTO',
    product_name: "Acme", lead_score: -935, contacted_at: null,
  });
  t.mock.method(globalThis, "fetch", async (input) => {
    const params = new URL(input).searchParams;
    requests.push(params);
    const offset = Number(params.get("offset"));
    const rows = Array.from({ length: Math.min(1000, 1200 - offset) }, (_, index) => row(offset + index));
    return new Response(JSON.stringify(rows), { headers: { "content-range": "*/1200" } });
  });
  const { csv, count } = await exportLeadsCsv({ search: "acme", contacted: "no" });

  assert.equal(count, 1200);
  assert.deepEqual(requests.map((params) => params.get("offset")), ["0", "1000"]);
  assert.ok(requests.every((params) => params.get("contacted_at") === "is.null" && params.get("search_text")));
  const lines = csv.split("\r\n");
  assert.ok(lines[0].startsWith("\uFEFFfull_name,job_title,"));
  assert.equal(lines.length, 1202);
  assert.ok(lines[1].startsWith(`"'=HYPERLINK(""http://x"")","The ""Boss""\nCTO",`));
  assert.match(lines[2], /^"Zoë, Jr\.",.*,Acme,-935,no,,no,,,$/s);
});

test("a very large export asks for filters instead of giving a partial file", async (t) => {
  fakeDatabase(t, 50_001);
  await assert.rejects(exportLeadsCsv({}), /50,001 leads match/);
});
