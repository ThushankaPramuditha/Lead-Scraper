import assert from "node:assert/strict";
import test from "node:test";

import {
  MIN_SALESNAV_CHUNK_COOLDOWN_MS,
  SALESNAV_CHUNK_COOLDOWN_MS,
  shouldPaceSalesNavChunk,
} from "../lib/salesnav-pacing.js";

test("enforces a minimum 15-minute Sales Navigator cooldown", () => {
  assert.equal(MIN_SALESNAV_CHUNK_COOLDOWN_MS, 15 * 60 * 1000);
  assert.ok(SALESNAV_CHUNK_COOLDOWN_MS >= MIN_SALESNAV_CHUNK_COOLDOWN_MS);
});

test("paces every chunk after the first and every retry", () => {
  assert.equal(shouldPaceSalesNavChunk({ attempt: 1, chunkIndex: 0 }), false);
  assert.equal(shouldPaceSalesNavChunk({ attempt: 1, chunkIndex: 1 }), true);
  assert.equal(shouldPaceSalesNavChunk({ attempt: 2, chunkIndex: 0 }), true);
  assert.equal(shouldPaceSalesNavChunk({ attempt: 3, chunkIndex: 8 }), true);
});
