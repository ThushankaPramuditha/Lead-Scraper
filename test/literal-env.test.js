import assert from "node:assert/strict";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import test from "node:test";

import { keepDollarSigns } from "../lib/literal-env.mjs";

test("the web app gets passwords with a dollar sign exactly as written", (t) => {
  const directory = mkdtempSync(path.join(tmpdir(), "literal-env-"));
  t.after(() => rmSync(directory, { recursive: true, force: true }));
  writeFileSync(
    path.join(directory, ".env"),
    "PASSWORD='a#b$cd$1'\nPLAIN=same\nESCAPED=x\\$y\nLOCAL='from$env'\n",
  );
  writeFileSync(path.join(directory, ".env.local"), "LOCAL=local\n");
  // What Next.js made of these files.
  const env = { NODE_ENV: "production", PASSWORD: "a#b", PLAIN: "set", ESCAPED: "x$y", LOCAL: "local" };
  keepDollarSigns(directory, env);
  assert.deepEqual(env, {
    NODE_ENV: "production", PASSWORD: "a#b$cd$1", PLAIN: "set", ESCAPED: "x$y", LOCAL: "local",
  });
});
