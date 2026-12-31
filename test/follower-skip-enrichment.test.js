import assert from "node:assert/strict";
import test from "node:test";

import {
  buildUnenrichedFollowerLeadRow,
  normalizeStepCountsForFailure,
} from "../workflows/follower-scrape-job.js";

test("builds a scraped follower row without RapidAPI enrichment data", () => {
  const row = buildUnenrichedFollowerLeadRow({
    item: {
      lead: {
        firstName: "Ada",
        lastName: "Lovelace",
        profileUrl: "https://www.linkedin.com/in/ada-lovelace/",
        position: "Engineer",
        companyName: "Analytical Engines",
        location: "London, United Kingdom",
      },
      searchUrl: "https://www.linkedin.com/sales/search/people?query=test",
    },
    queuedJob: {
      id: "job-1",
      companyName: "JMP",
      companyUrn: "49440",
      searchUrl: "https://www.linkedin.com/sales/search/people",
    },
    selectedAccountId: "sender-1",
    rowId: 42,
  });

  assert.equal(row.id, 42);
  assert.equal(row.full_name, "Ada Lovelace");
  assert.equal(row.linkedin_username, "ada-lovelace");
  assert.equal(row.linkedin_enrichment_status, "skipped");
  assert.equal(row.linkedin_enriched_at, null);
  assert.equal(row.raw_enrichment_data, undefined);
});

test("does not turn a deliberately skipped enrichment step into a failure", () => {
  const steps = normalizeStepCountsForFailure({
    enrichment: { status: "skipped", reason: "user_requested" },
    save: { status: "running" },
  });

  assert.deepEqual(steps.enrichment, {
    status: "skipped",
    reason: "user_requested",
  });
  assert.equal(steps.save.status, "failed");
});
