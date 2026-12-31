import assert from "node:assert/strict";
import test from "node:test";
import { filterValidSalesNavAccounts } from "../lib/heyreach.js";

function account(overrides = {}) {
  return {
    isActive: false,
    hasNavigator: true,
    connectionRequestCooldown: false,
    hasProxyIssue: false,
    isValidNavigator: true,
    ...overrides,
  };
}

test("allows an accessible Sales Navigator account even when HeyReach marks it inactive", () => {
  assert.equal(filterValidSalesNavAccounts([account()]).length, 1);
});

test("keeps the remaining Sales Navigator safety checks enabled", () => {
  const candidates = [
    account({ hasNavigator: false }),
    account({ connectionRequestCooldown: true }),
    account({ hasProxyIssue: true }),
    account({ isValidNavigator: false }),
  ];

  assert.deepEqual(filterValidSalesNavAccounts(candidates), []);
});
