import assert from "node:assert/strict";
import test from "node:test";

import {
  calculateLeadScore,
  NON_PREMIUM_COUNTRY_PENALTY,
} from "../lib/lead-scoring.js";

function leadWithLocation(location) {
  return {
    basic_info: {
      location,
      headline: "Platform Engineer",
    },
  };
}

test("subtracts 1000 from the calculated score outside the premium allowlist", () => {
  const premiumScore = calculateLeadScore(leadWithLocation({ country_code: "BR" }), "AWS");
  const nonPremiumScore = calculateLeadScore(
    leadWithLocation({ country_code: "AR", country: "Argentina" }),
    "AWS",
  );

  assert.equal(nonPremiumScore, premiumScore + NON_PREMIUM_COUNTRY_PENALTY);

  const indiaScore = calculateLeadScore(
    leadWithLocation({ country_code: "IN", country: "India" }),
    "AWS",
  );
  assert.ok(indiaScore >= -1100 && indiaScore <= -900);
});

test("continues normal scoring for premium country codes", () => {
  const usScore = calculateLeadScore(leadWithLocation({ country_code: "US" }), "AWS");
  const brazilScore = calculateLeadScore(leadWithLocation({ country_code: "BR" }), "AWS");

  assert.ok(usScore >= -100 && usScore <= 100);
  assert.ok(brazilScore >= -100 && brazilScore <= 100);
});

test("recognizes premium country names in string locations", () => {
  const score = calculateLeadScore(leadWithLocation("Paris, France"), "AWS");
  assert.ok(score >= -100 && score <= 100);
});

test("subtracts 1000 when the country is missing or unrecognized", () => {
  const premiumScore = calculateLeadScore(leadWithLocation({ country_code: "JP" }), "AWS");

  assert.equal(
    calculateLeadScore(leadWithLocation(null), "AWS"),
    premiumScore + NON_PREMIUM_COUNTRY_PENALTY,
  );
  assert.equal(
    calculateLeadScore(leadWithLocation("Unknown"), "AWS"),
    premiumScore + NON_PREMIUM_COUNTRY_PENALTY,
  );
});
