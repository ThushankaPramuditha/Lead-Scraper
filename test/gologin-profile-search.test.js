import assert from "node:assert/strict";
import test from "node:test";
import { filterGoLoginProfiles } from "../lib/gologin-profile-search.js";

const profiles = [
  { id: "a", name: "[ID: 100] Alex Example", notes: "Sales team", osLabel: "Windows" },
  { id: "b", name: "[ID: 200] Sam  Sample", notes: null, osLabel: "macOS" },
];
const ids = (search) => filterGoLoginProfiles(profiles, search).map((profile) => profile.id);

test("matches profiles by name, ID, notes and system", () => {
  assert.deepEqual(ids("ALEX"), ["a"]);
  assert.deepEqual(ids("200"), ["b"]);
  assert.deepEqual(ids("sales"), ["a"]);
  assert.deepEqual(ids("macos"), ["b"]);
});

test("accepts words in any order and returns everything for a blank search", () => {
  assert.deepEqual(ids(" sample sam "), ["b"]);
  assert.deepEqual(ids("  "), ["a", "b"]);
  assert.deepEqual(ids("alex sample"), []);
});
