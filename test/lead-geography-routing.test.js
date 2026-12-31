import assert from "node:assert/strict";
import test from "node:test";

import {
  getLeadTableForProductColor,
  isPremiumLeadRow,
  partitionLeadRowsByGeography,
} from "../lib/data.js";
import { isPremiumCountryCode } from "../lib/lead-scoring.js";

const PREMIUM_COUNTRY_CODES = [
  "AL", "AD", "AU", "AT", "BE", "BA", "BR", "BG", "CA", "HR", "CY", "CZ", "DK",
  "EE", "FI", "FR", "GE", "DE", "GR", "HU", "IS", "IE", "IL", "IT", "JP", "LV",
  "LI", "LT", "LU", "MT", "MD", "MC", "ME", "NL", "MK", "NO", "PL", "PT", "RO",
  "SM", "RS", "SG", "SK", "SI", "ES", "SE", "CH", "TR", "GB", "UK", "US", "AE",
];

test("recognizes the complete premium country-code allowlist", () => {
  PREMIUM_COUNTRY_CODES.forEach((countryCode) => {
    assert.equal(isPremiumCountryCode(countryCode), true, countryCode);
  });
  assert.equal(isPremiumCountryCode("IN"), false);
  assert.equal(isPremiumCountryCode(null), false);
});

test("routes listed country codes to the existing premium tables", () => {
  assert.equal(isPremiumLeadRow({ linkedin_location_data: { country_code: "US" } }), true);
  assert.equal(isPremiumLeadRow({ linkedin_location_data: { country_code: "uk" } }), true);
  assert.equal(getLeadTableForProductColor("orange"), "Leads_autoscrape");
  assert.equal(getLeadTableForProductColor("yellow"), "Leads_autoscrape_yellow");
});

test("routes unlisted or missing country codes to non-premium tables", () => {
  const rows = [
    { id: 1, linkedin_location_data: { country_code: "CA" } },
    { id: 2, linkedin_location_data: { country_code: "IN" } },
    { id: 3, linkedin_location_data: { country: "France" } },
    { id: 4, linkedin_location_data: null },
  ];
  const partitions = partitionLeadRowsByGeography(rows);

  assert.deepEqual(partitions.premium.map((row) => row.id), [1]);
  assert.deepEqual(partitions.nonPremium.map((row) => row.id), [2, 3, 4]);
  assert.equal(
    getLeadTableForProductColor("orange", { premium: false }),
    "Leads_autoscrape_nonpremium",
  );
  assert.equal(
    getLeadTableForProductColor("yellow", { premium: false }),
    "Leads_autoscrape_yellow_nonpremium",
  );
});
