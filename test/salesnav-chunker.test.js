import assert from "node:assert/strict";
import test from "node:test";

import {
  addSalesNavFilterValues,
  chunkSalesNavigatorSearch,
  parseSalesNavDisplayCount,
  partitionSalesNavFacets,
  salesNavSearchQueryFromUrl,
  salesNavSearchUrlForQuery,
  splitSalesNavFilters,
  unwrapSalesNavSearchResponse,
} from "../lib/salesnav-chunker.js";

const BASE_QUERY =
  "(recentSearchParam:(doLogHistory:true),filters:List((type:FOLLOWS_YOUR_COMPANY,values:List((id:CF,selectionType:INCLUDED)))))";
const BASE_URL = `https://www.linkedin.com/sales/search/people?query=${encodeURIComponent(BASE_QUERY)}&viewAllFilters=true`;
const SESSION = {
  apiUrl:
    "https://www.linkedin.com/sales-api/salesApiLeadSearch?q=searchQuery&decorationId=com.linkedin.sales.deco.desktop.searchv2.LeadSearchResult-99",
  decorationId: "com.linkedin.sales.deco.desktop.searchv2.LeadSearchResult-99",
  headers: {
    accept: "application/vnd.linkedin.normalized+json+2.1",
    "csrf-token": "ajax:123",
  },
  cookie: "li_at=secret; JSESSIONID=ajax:123",
};

test("parses, extends, and rebuilds a Sales Navigator people search", () => {
  const query = salesNavSearchQueryFromUrl(BASE_URL);
  assert.equal(query, BASE_QUERY);

  const extended = addSalesNavFilterValues(query, "REGION", [
    "(id:103644278,text:United%20States,selectionType:INCLUDED)",
  ]);
  const filters = splitSalesNavFilters(extended).filters;

  assert.equal(filters.length, 2);
  assert.match(filters[1], /^\(type:REGION,/);
  assert.equal(salesNavSearchQueryFromUrl(salesNavSearchUrlForQuery(BASE_URL, extended)), extended);
});

test("parses LinkedIn display counts", () => {
  assert.equal(parseSalesNavDisplayCount("2.5K+"), 2500);
  assert.equal(parseSalesNavDisplayCount("1,234"), 1234);
  assert.equal(parseSalesNavDisplayCount("1.2M"), 1_200_000);
  assert.equal(parseSalesNavDisplayCount("unknown"), null);
});

test("unwraps LinkedIn's normalized Sales Navigator response", () => {
  const metadata = { filters: [] };
  const normalized = {
    data: {
      paging: { total: 817, count: 25, start: 0 },
      metadata,
      "*elements": ["urn:li:fs_salesProfile:1"],
    },
    included: [{ entityUrn: "urn:li:fs_salesProfile:1" }],
  };

  assert.equal(unwrapSalesNavSearchResponse(normalized), normalized.data);
  assert.equal(unwrapSalesNavSearchResponse(normalized).paging.total, 817);
});

test("partitions ordered headcount facets into balanced contiguous groups", () => {
  const values = [900, 800, 400, 300].map((count, index) => ({
    valueId: String(index),
    label: String(index),
    count,
  }));
  const groups = partitionSalesNavFacets(values, 2);

  assert.deepEqual(groups.map((group) => group.map((value) => value.count)), [
    [900],
    [800, 400, 300],
  ]);
});

test("keeps a verified search under the limit as one chunk", async () => {
  const originalFetch = globalThis.fetch;
  const requests = [];

  globalThis.fetch = async (url, options) => {
    requests.push({ url: String(url), options });
    return new Response(JSON.stringify({ paging: { total: 1200 }, metadata: {} }), {
      status: 200,
      headers: { "content-type": "application/json" },
    });
  };

  try {
    const manifest = await chunkSalesNavigatorSearch({
      searchUrl: BASE_URL,
      session: SESSION,
      delayMs: 0,
    });

    assert.equal(manifest.rootTotal, 1200);
    assert.equal(manifest.actualChunks, 1);
    assert.equal(manifest.chunks[0].url, salesNavSearchUrlForQuery(BASE_URL, BASE_QUERY));
    assert.equal(requests[0].options.headers.cookie, SESSION.cookie);
    assert.equal(new URL(requests[0].url).pathname, "/sales-api/salesApiLeadSearch");
  } finally {
    globalThis.fetch = originalFetch;
  }
});

test("creates verified include/exclude chunks from a live facet", async () => {
  const originalFetch = globalThis.fetch;

  globalThis.fetch = async (url) => {
    const query = new URL(String(url)).searchParams.get("query");
    let total = 4000;

    if (query.includes("selectionType:INCLUDED") && query.includes("type:REGION")) {
      total = 2000;
    } else if (query.includes("selectionType:EXCLUDED") && query.includes("type:REGION")) {
      total = 2000;
    }

    return new Response(
      JSON.stringify({
        paging: { total },
        metadata: {
          filters: [
            {
              singleFilterMetadata: {
                type: "REGION",
                values: [
                  {
                    id: "103644278",
                    displayValue: "United States",
                    displayCount: "2K",
                  },
                ],
              },
            },
          ],
        },
      }),
      { status: 200, headers: { "content-type": "application/json" } },
    );
  };

  try {
    const manifest = await chunkSalesNavigatorSearch({
      searchUrl: BASE_URL,
      session: SESSION,
      delayMs: 0,
      beamWidth: 1,
      useCategoricalHeadcount: false,
      lazyComplementSplits: true,
      requireCompleteCoverage: true,
    });

    assert.equal(manifest.rootTotal, 4000);
    assert.equal(manifest.actualChunks, 2);
    assert.deepEqual(manifest.chunks.map((chunk) => chunk.total), [2000, 2000]);
    assert.deepEqual(
      manifest.chunks.map((chunk) => chunk.logic[0].selection),
      ["INCLUDED", "EXCLUDED"],
    );
  } finally {
    globalThis.fetch = originalFetch;
  }
});

test("complete planner backtracks from a dead end without using incomplete headcount facets", async () => {
  const originalFetch = globalThis.fetch;

  const facet = (type, id, displayValue, displayCount) => ({
    singleFilterMetadata: {
      type,
      values: [{ id, displayValue, displayCount }],
    },
  });

  globalThis.fetch = async (url) => {
    const query = new URL(String(url)).searchParams.get("query");
    let total;
    let filters;

    if (query.includes("type:SENIORITY_LEVEL")) {
      total = 2000;
      filters = [];
    } else if (query.includes("type:INDUSTRY")) {
      total = 4000;
      filters = [facet("SENIORITY_LEVEL", "10", "Director", "2K")];
    } else if (query.includes("type:REGION")) {
      total = 4000;
      filters = [];
    } else {
      total = 8000;
      filters = [
        // This categorical facet omits half the root and must not be used by
        // the complete-coverage follower strategy.
        facet("COMPANY_HEADCOUNT", "A", "Self-employed", "4K"),
        facet("REGION", "1", "Dead-end region", "4K"),
        facet("INDUSTRY", "2", "Splittable industry", "4K"),
      ];
    }

    return new Response(
      JSON.stringify({ paging: { total }, metadata: { filters } }),
      { status: 200, headers: { "content-type": "application/json" } },
    );
  };

  try {
    const manifest = await chunkSalesNavigatorSearch({
      searchUrl: BASE_URL,
      session: SESSION,
      delayMs: 0,
      maxRequests: 20,
      maxCandidates: 7,
      useCategoricalHeadcount: false,
      lazyComplementSplits: true,
      requireCompleteCoverage: true,
    });

    assert.equal(manifest.rootTotal, 8000);
    assert.equal(manifest.actualChunks, 4);
    assert.equal(manifest.possibleCoverageGap, 0);
    assert.equal(manifest.sumOfChunkCounts, 8000);
    assert.ok(manifest.chunks.every((chunk) => chunk.total <= 2500));
    assert.ok(
      manifest.chunks.every((chunk) =>
        chunk.logic.every((step) => step.dimension !== "COMPANY_HEADCOUNT"),
      ),
    );
  } finally {
    globalThis.fetch = originalFetch;
  }
});

test("peel planner recursively removes verified small slices from the complete remainder", async () => {
  const originalFetch = globalThis.fetch;

  globalThis.fetch = async (url) => {
    const query = new URL(String(url)).searchParams.get("query");
    const industryStart = query.indexOf("(type:INDUSTRY");
    const industryExpression = industryStart >= 0 ? query.slice(industryStart) : "";
    const included = industryExpression.includes("selectionType:INCLUDED");
    const excludedCount = [
      ...industryExpression.matchAll(/selectionType:EXCLUDED/g),
    ].length;
    const total = included ? 2000 : Math.max(2000, 6000 - excludedCount * 2000);

    return new Response(
      JSON.stringify({
        paging: { total },
        metadata: {
          filters: total <= 2500 || included
            ? []
            : [
                {
                  singleFilterMetadata: {
                    type: "INDUSTRY",
                    values: [
                      {
                        id: String(excludedCount + 1),
                        displayValue: `Industry ${excludedCount + 1}`,
                        displayCount: "2K",
                      },
                    ],
                  },
                },
              ],
        },
      }),
      { status: 200, headers: { "content-type": "application/json" } },
    );
  };

  try {
    const manifest = await chunkSalesNavigatorSearch({
      searchUrl: BASE_URL,
      session: SESSION,
      delayMs: 0,
      requireCompleteCoverage: true,
      useCategoricalHeadcount: false,
      peelComplementSplits: true,
      maxDepth: 10,
    });

    assert.equal(manifest.rootTotal, 6000);
    assert.equal(manifest.actualChunks, 3);
    assert.equal(manifest.sumOfChunkCounts, 6000);
    assert.equal(manifest.possibleCoverageGap, 0);
    assert.deepEqual(
      manifest.chunks.map((chunk) => chunk.logic[0].selection),
      ["INCLUDED", "EXCLUDED", "EXCLUDED"],
    );
  } finally {
    globalThis.fetch = originalFetch;
  }
});

const searchUrlFor = (query) =>
  `https://www.linkedin.com/sales/search/people?query=${encodeURIComponent(query)}`;

test("sends names with reserved characters to LinkedIn encoded", async () => {
  const raw =
    "(recentSearchParam:(id:6306436564,doLogHistory:true),filters:List((type:CURRENT_COMPANY,values:List((id:urn:li:organization:2382910,text:Amazon Web Services (AWS),selectionType:INCLUDED,parent:(id:0)))),(type:FUNCTION,values:List((id:8,text:Engineering,selectionType:INCLUDED),(id:13,text:Information Technology,selectionType:INCLUDED)))))";
  const originalFetch = globalThis.fetch;
  let sentUrl;
  globalThis.fetch = async (url) => {
    sentUrl = String(url);
    return new Response(JSON.stringify({ paging: { total: 10 }, metadata: {} }));
  };

  try {
    const manifest = await chunkSalesNavigatorSearch({
      searchUrl: searchUrlFor(raw),
      session: SESSION,
      delayMs: 0,
    });
    const company =
      "(id:urn%3Ali%3Aorganization%3A2382910,text:Amazon%20Web%20Services%20%28AWS%29,selectionType:INCLUDED,parent:(id:0))";
    assert.ok(sentUrl.includes(company));
    assert.ok(sentUrl.includes("(id:13,text:Information%20Technology,selectionType:INCLUDED)"));
    // The links handed to HeyReach carry the same encoded value.
    assert.ok(new URL(manifest.chunks[0].url).searchParams.get("query").includes(company));
  } finally {
    globalThis.fetch = originalFetch;
  }
});

test("normalizing keeps encoded values and handles awkward names and keywords", () => {
  const encoded =
    "(filters:List((type:PAST_COMPANY,values:List((id:urn%3Ali%3Aorganization%3A1586,text:R%26D%20%28EU%29,selectionType:EXCLUDED,parent:(id:0))))),keywords:Huntress)";
  assert.equal(salesNavSearchQueryFromUrl(searchUrlFor(encoded)), encoded);

  const awkward =
    "(filters:List((type:CURRENT_COMPANY,values:List((text:Foo, Inc. :),selectionType:INCLUDED),(id:5,text:100% Fun,selectionType:EXCLUDED)))),keywords:CEO OR (CTO, VP))";
  const query = salesNavSearchQueryFromUrl(searchUrlFor(awkward));
  assert.equal(
    query,
    "(filters:List((type:CURRENT_COMPANY,values:List((text:Foo%2C%20Inc.%20%3A%29,selectionType:INCLUDED),(id:5,text:100%25%20Fun,selectionType:EXCLUDED)))),keywords:CEO%20OR%20%28CTO%2C%20VP%29)",
  );
  assert.equal(salesNavSearchQueryFromUrl(salesNavSearchUrlForQuery(BASE_URL, query)), query);
});
