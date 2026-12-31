import assert from "node:assert/strict";
import test from "node:test";

import {
  extractPositionIdsFromExperienceHtml,
  positionStartDate,
} from "../lib/gologin-position.js";

test("uses the current month so the target company becomes the primary position", () => {
  assert.deepEqual(positionStartDate(new Date(2026, 8, 12)), {
    year: 2026,
    month: 9,
    day: 0,
  });
});

test("preserves LinkedIn experience order while deduplicating position ids", () => {
  const html = [
    "/details/experience/edit/forms/300/",
    "/details/experience/edit/forms/200/",
    "/details/experience/edit/forms/300/",
  ].join(" ");

  assert.deepEqual(extractPositionIdsFromExperienceHtml(html), ["300", "200"]);
});
