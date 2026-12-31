import assert from "node:assert/strict";
import test from "node:test";

import {
  calculateLeadScore,
  explainLeadScore,
  explainSavedLeadScore,
  formatScoreExplanation,
} from "../lib/lead-scoring.js";
import { matchLeadToSearch, parseSearchCriteria } from "../lib/search-match.js";

const value = (text, { id, excluded = false } = {}) =>
  `(${id ? `id:${encodeURIComponent(id)},` : ""}text:${encodeURIComponent(text)},selectionType:${excluded ? "EXCLUDED" : "INCLUDED"})`;
const search = (...filters) =>
  `https://www.linkedin.com/sales/search/people?query=${encodeURIComponent(
    `(filters:List(${filters.map(([type, ...values]) => `(type:${type},values:List(${values.join(",")}))`).join(",")}))`,
  )}`;
const lead = (fields = {}) => ({
  linkedin_enrichment_status: "success",
  job_title: "Cloud Engineer",
  company_name: "Amazon Web Services",
  linkedin_current_company: "Amazon Web Services (AWS)",
  linkedin_location_data: { country_code: "US", full: "Seattle, Washington, United States" },
  linkedin_experience_data: [],
  ...fields,
});
const status = (row, ...filters) => matchLeadToSearch(row, parseSearchCriteria(search(...filters))).status;

test("matches a company by LinkedIn id or by name", () => {
  const aws = ["CURRENT_COMPANY", value("Amazon Web Services (AWS)", { id: "urn:li:organization:2382910" })];
  assert.equal(status(lead(), aws), "match");
  const renamed = { company_name: "Annapurna", linkedin_current_company: "Annapurna" };
  assert.equal(status(lead({ ...renamed, linkedin_current_company_urn: "urn:li:fsd_company:2382910" }), aws), "match");
  assert.equal(status(lead({ ...renamed, linkedin_current_company_urn: "2382910" }), aws), "match");

  const moved = matchLeadToSearch(lead(renamed), parseSearchCriteria(search(aws)));
  assert.equal(moved.status, "mismatch");
  assert.match(moved.reason, /Annapurna, but the search asked for Amazon Web Services \(AWS\)/);
  // A second current job counts too.
  const second = [{ is_current: true, company: "Amazon Web Services" }];
  assert.equal(status(lead({ ...renamed, linkedin_experience_data: second }), aws), "match");
  assert.equal(status(lead({ company_name: null, linkedin_current_company: null }), aws), "unknown");
});

test("respects excluded companies without catching similar names", () => {
  const without = (name) => ["CURRENT_COMPANY", value(name, { excluded: true })];
  assert.equal(status(lead(), without("Amazon Web Services")), "mismatch");
  assert.equal(status(lead(), without("Amazon")), "match");
});

test("compares titles by meaning, not by spelling", () => {
  const asks = (...titles) => ["CURRENT_TITLE", ...titles.map((title) => value(title))];
  assert.equal(status(lead({ job_title: "CTO" }), asks("Chief Technology Officer")), "match");
  assert.equal(status(lead({ job_title: "Sr. Cloud Engineer" }), asks("Engineer, Cloud")), "match");
  assert.equal(status(lead(), asks("Recruiter", "Cloud Engineer")), "match");
  assert.equal(status(lead(), asks("Recruiter OR Engineer")), "match");
  assert.equal(status(lead(), asks("Recruiter")), "mismatch");
  assert.equal(status(lead(), asks("Engineer NOT Cloud")), "unknown");
});

test("flags a location only when the country proves it", () => {
  const asks = (...places) => ["REGION", ...places.map((place) => value(place))];
  assert.equal(status(lead(), asks("United States")), "match");
  assert.equal(status(lead(), asks("United Kingdom")), "mismatch");
  assert.equal(status(lead(), asks("London Area, United Kingdom")), "mismatch");
  assert.equal(status(lead(), asks("Seattle")), "match");
  assert.equal(status(lead(), asks("North America")), "unknown");
  assert.equal(status(lead(), asks("United Kingdom", "EMEA")), "unknown");
  assert.equal(status(lead({ linkedin_location_data: { country_code: "TR" } }), asks("Türkiye")), "match");
  assert.equal(status(lead({ linkedin_location_data: null, location: "Leeds, England, United Kingdom" }), asks("United Kingdom")), "match");
});

test("says so when nothing can be compared", () => {
  assert.equal(parseSearchCriteria("https://www.linkedin.com/sales/search/people?savedSearchId=1"), null);
  assert.equal(matchLeadToSearch(lead(), null).status, "unknown");
  const functions = parseSearchCriteria(search(["FUNCTION", value("Engineering", { id: "8" })]));
  assert.deepEqual(functions, { checks: [], unchecked: ["Function"] });
  assert.equal(matchLeadToSearch(lead(), functions).status, "unknown");
  assert.equal(status(lead({ linkedin_enrichment_status: "failed" }), ["REGION", value("France")]), "unknown");
});

test("score parts add up to the score", () => {
  const data = (country, title, about = "") => ({
    data: {
      basic_info: { headline: title, about, location: { country_code: country } },
      experience: [{ is_current: true, title, description: "" }],
    },
  });
  const cases = [
    data("US", "Acme Administrator", "I managed Acme for years and enjoyed all of that work"),
    data("IN", "Junior Developer"),
    data("US", "Recruiter"),
    {},
    null,
  ];

  for (const raw of cases) {
    const { total, factors } = explainLeadScore(raw, "Acme");
    assert.equal(factors.reduce((sum, factor) => sum + factor.points, 0), total);
    assert.equal(calculateLeadScore(raw, "Acme"), total);
  }

  const row = { product_name: "Acme", raw_enrichment_data: cases[0], linkedin_enrichment_status: "success" };
  row.lead_score = calculateLeadScore(cases[0], "Acme");
  assert.match(formatScoreExplanation(explainSavedLeadScore(row)), /^Product evidence 32 \(product in current job title, described as used\)/);
  assert.equal(explainSavedLeadScore({ ...row, lead_score: row.lead_score + 1 }), null);
  assert.equal(explainSavedLeadScore({ ...row, lead_score: null }), null);
});

test("only the whole word HR counts as an HR role", () => {
  const role = (title) =>
    explainLeadScore({ data: { basic_info: { headline: title } } }, "Acme").factors.find(
      (factor) => factor.label === "Role",
    ).points;
  assert.equal(role("Threat Analyst"), 20);
  assert.equal(role("Chrome Developer"), 20);
  assert.equal(role("HR Analyst"), 0);
  assert.equal(role("Analyst (HR/Payroll)"), 0);
});

test("executive acronyms count only as whole words", () => {
  const seniority = (title) =>
    explainLeadScore({ data: { basic_info: { headline: title } } }, "Acme").factors.find(
      (factor) => factor.label === "Seniority",
    ).points;
  for (const title of ["COO", "CTO/Co-founder", "SVP Sales", "VP, Data", "Managing Director"]) {
    assert.equal(seniority(title), 0, title);
  }
  for (const title of ["Project Coordinator", "Contractor", "Doctor"]) {
    assert.equal(seniority(title), 5, title);
  }
});
