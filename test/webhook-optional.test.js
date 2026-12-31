import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import test from "node:test";

// The live address used to be built into the code, so a test setup without its
// own address reported to the live n8n workflow.
for (const file of ["workflows/scrape-job.js", "workflows/follower-scrape-job.js", ".env.example"]) {
  test(`${file} has no built-in webhook address`, () => {
    const text = readFileSync(new URL(`../${file}`, import.meta.url), "utf8");
    assert.doesNotMatch(text, /https?:\/\/[^\s"']*\/webhook\//);
  });
}
