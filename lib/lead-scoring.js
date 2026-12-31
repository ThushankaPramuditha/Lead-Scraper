const USAGE_CONTEXT_WORDS = [
  "used",
  "using",
  "implemented",
  "deployed",
  "configured",
  "migrated",
  "integrated",
  "managed",
  "administered",
  "maintained",
  "monitored",
  "optimized",
  "automated",
  "built",
  "developed",
  "worked with",
  "experience with",
  "responsible for",
  "supported",
  "operated",
  "owned",
  "ran",
  "setup",
  "set up",
];

const TECH_ROLE_PATTERNS = [
  "devops",
  "sre",
  "site reliability",
  "platform engineer",
  "cloud engineer",
  "security engineer",
  "data engineer",
  "software engineer",
  "developer",
  "backend",
  "full stack",
  "frontend",
  "sysadmin",
  "system administrator",
  "infrastructure",
  "technical consultant",
  "solutions engineer",
  "engineer",
  "administrator",
  "architect",
  "analyst",
  "implementation",
  "operations",
  "it manager",
];

const BAD_ROLE_PATTERNS = [
  "recruiter",
  "talent acquisition",
  "human resources",
  "account executive",
  "sales development",
  "business development",
  "bdr",
  "sdr",
];

const SENIORITY_JUNIOR_MID = ["junior", "associate", "analyst", "specialist"];
const SENIORITY_SENIOR = ["senior", "sr.", "sr "];
const SENIORITY_HIGH = ["lead", "principal", "staff", "architect"];
const SENIORITY_MANAGER = ["manager", "head of"];
const SENIORITY_EXEC = [
  "director",
  "vice president",
  "founder",
  "chief",
  "president",
];
// Whole words only: "coo" is also part of "coordinator", and "cto" of "contractor".
const SENIORITY_EXEC_ACRONYMS = /\b(?:[aes]?vp|ceo|cto|cio|ciso|cmo|coo)\b/;

const CLIENT_LIST_PATTERNS = [
  "clients include",
  "customers include",
  "client roster",
  "worked with brands",
  "partners include",
  "portfolio includes",
  "our clients",
  "clientele includes",
  "brands include",
];

const STANDARD_LEAD_SCORE_MIN = -100;
export const NON_PREMIUM_COUNTRY_PENALTY = -1000;
export const LEAD_SCORE_MIN = STANDARD_LEAD_SCORE_MIN + NON_PREMIUM_COUNTRY_PENALTY;
export const LEAD_SCORE_MAX = 100;
const DEFAULT_LEAD_SCORE = 0;

export const PREMIUM_COUNTRY_CODES = new Set([
  "AL", "AD", "AU", "AT", "BE", "BA", "BR", "BG", "CA",
  "HR", "CY", "CZ", "DK", "EE", "FI", "FR", "GE", "DE",
  "GR", "HU", "IS", "IE", "IL", "IT", "JP", "LV", "LI",
  "LT", "LU", "MT", "MD", "MC", "ME", "NL", "MK", "NO",
  "PL", "PT", "RO", "SM", "RS", "SG", "SK", "SI", "ES",
  "SE", "CH", "TR", "GB", "UK", "US", "AE",
]);

export function isPremiumCountryCode(value) {
  const countryCode = String(value || "").trim().toUpperCase();
  return Boolean(countryCode) && PREMIUM_COUNTRY_CODES.has(countryCode);
}

const REGION_NAMES = new Intl.DisplayNames(["en"], { type: "region" });
const PREMIUM_COUNTRY_NAMES = new Set(
  [...PREMIUM_COUNTRY_CODES].map((countryCode) => cleanText(REGION_NAMES.of(countryCode))),
);

[
  "bosnia and herzegovina",
  "czech republic",
  "moldova",
  "republic of moldova",
  "macedonia",
  "north macedonia",
  "turkey",
  "türkiye",
  "uk",
  "u.k.",
  "united kingdom",
  "usa",
  "u.s.a.",
  "united states",
  "united states of america",
  "uae",
  "u.a.e.",
  "united arab emirates",
].forEach((countryName) => PREMIUM_COUNTRY_NAMES.add(countryName));

function cleanText(value) {
  if (value === null || value === undefined) {
    return "";
  }

  if (typeof value === "string") {
    return value.toLowerCase();
  }

  return String(value).toLowerCase();
}

function containsAny(text, patterns) {
  const normalized = cleanText(text);
  return patterns.some((pattern) => normalized.includes(pattern));
}

function safeInt(value, fallback = 0) {
  if (value === null || value === undefined) {
    return fallback;
  }

  if (typeof value === "number") {
    return Number.isNaN(value) ? fallback : Math.trunc(value);
  }

  const parsed = Number.parseInt(String(value), 10);
  return Number.isNaN(parsed) ? fallback : parsed;
}

function normalizeEnrichment(raw) {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) {
    return {};
  }

  if (raw.data && typeof raw.data === "object" && !Array.isArray(raw.data)) {
    return raw.data;
  }

  return raw;
}

function getExperienceItems(data) {
  return Array.isArray(data.experience) ? data.experience : [];
}

function getCurrentExperienceItems(data) {
  return getExperienceItems(data).filter(
    (exp) => exp && typeof exp === "object" && exp.is_current === true,
  );
}

function joinItemsText(items, fields) {
  if (!Array.isArray(items)) {
    return "";
  }

  const parts = [];

  for (const item of items) {
    if (!item || typeof item !== "object") {
      continue;
    }

    for (const field of fields) {
      const value = item[field];
      if (value) {
        parts.push(String(value));
      }
    }
  }

  return parts.join(" ").toLowerCase();
}

function getBasicInfo(data) {
  return data.basic_info && typeof data.basic_info === "object" ? data.basic_info : data;
}

function isPremiumCountryLocation(location) {
  if (!location) {
    return false;
  }

  let countryCode = "";
  let countryText = "";

  if (typeof location === "object") {
    countryCode = String(
      location.country_code || location.countryCode || location.iso2 || location.code || "",
    ).trim().toUpperCase();
    countryText = cleanText(location.country || location.country_name || location.countryName);
  } else {
    const locationText = String(location).trim();
    countryCode = locationText.length === 2 ? locationText.toUpperCase() : "";
    countryText = cleanText(locationText);
  }

  if (countryCode) {
    return isPremiumCountryCode(countryCode);
  }

  if (!countryText) {
    return false;
  }

  if (PREMIUM_COUNTRY_NAMES.has(countryText)) {
    return true;
  }

  return [...PREMIUM_COUNTRY_NAMES].some((countryName) => {
    const escapedName = escapeRegExp(countryName);
    return new RegExp(`(^|[^a-z])${escapedName}([^a-z]|$)`, "i").test(countryText);
  });
}

function escapeRegExp(value) {
  return String(value).replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}

function regexProduct(productName) {
  const trimmed = String(productName || "").trim();

  if (!trimmed) {
    return "";
  }

  return `(?<![a-z0-9])${escapeRegExp(trimmed.toLowerCase())}(?![a-z0-9])`;
}

function productInText(productName, text) {
  const productRe = regexProduct(productName);

  if (!productRe) {
    return false;
  }

  return new RegExp(productRe, "i").test(cleanText(text));
}

function productNearContext(productName, text, distance = 90) {
  const normalizedText = cleanText(text);
  const productRe = regexProduct(productName);

  if (!productRe) {
    return false;
  }

  const contextRe = USAGE_CONTEXT_WORDS.map(escapeRegExp).join("|");
  const patterns = [
    new RegExp(`(${contextRe}).{0,${distance}}${productRe}`, "is"),
    new RegExp(`${productRe}.{0,${distance}}(${contextRe})`, "is"),
  ];

  return patterns.some((pattern) => pattern.test(normalizedText));
}

function productNearClientList(productName, text, distance = 160) {
  const normalizedText = cleanText(text);
  const productRe = regexProduct(productName);

  if (!productRe) {
    return false;
  }

  const clientRe = CLIENT_LIST_PATTERNS.map(escapeRegExp).join("|");
  return new RegExp(`(${clientRe}).{0,${distance}}${productRe}`, "is").test(normalizedText);
}

function scoreKeywordMatch(data, productName) {
  const basic = getBasicInfo(data);

  const headline = cleanText(basic.headline);
  const about = cleanText(basic.about);
  const currentExp = getCurrentExperienceItems(data);
  const pastExp = getExperienceItems(data).filter(
    (exp) => exp && typeof exp === "object" && exp.is_current !== true,
  );

  const currentExpTitleText = joinItemsText(currentExp, ["title"]);
  const currentExpDescText = joinItemsText(currentExp, ["description"]);
  const pastExpText = joinItemsText(pastExp, ["title", "description", "company"]);
  const projectsText = joinItemsText(data.projects, ["name", "description"]);
  const featuredText = joinItemsText(data.featured, ["title", "description"]);
  const hashtagsText = Array.isArray(basic.creator_hashtags)
    ? basic.creator_hashtags.join(" ").toLowerCase()
    : "";

  let locationScore = 0;
  let place = "";

  if (productInText(productName, currentExpTitleText)) {
    locationScore = 22;
    place = "current job title";
  } else if (productInText(productName, currentExpDescText)) {
    locationScore = 20;
    place = "current job description";
  } else if (productInText(productName, headline)) {
    locationScore = 17;
    place = "headline";
  } else if (productInText(productName, about)) {
    locationScore = 14;
    place = "About section";
  } else if (productInText(productName, projectsText)) {
    locationScore = 12;
    place = "projects";
  } else if (productInText(productName, pastExpText)) {
    locationScore = 8;
    place = "past jobs";
  } else if (productInText(productName, featuredText)) {
    locationScore = 5;
    place = "featured posts";
  } else if (productInText(productName, hashtagsText)) {
    locationScore = 3;
    place = "hashtags";
  }

  const allText = [
    headline,
    about,
    currentExpTitleText,
    currentExpDescText,
    pastExpText,
    projectsText,
    featuredText,
    hashtagsText,
  ].join(" ");

  const contextBonus = productNearContext(productName, allText) ? 10 : 0;

  return {
    points: Math.min(locationScore + contextBonus, 35),
    note: !place
      ? "product not mentioned"
      : `product in ${place}${contextBonus ? ", described as used" : ""}`,
  };
}

function scoreRole(data) {
  const basic = getBasicInfo(data);
  const headline = cleanText(basic.headline);
  const currentExpTitleText = joinItemsText(getCurrentExperienceItems(data), ["title"]);
  const titleText = `${headline} ${currentExpTitleText}`;

  // "hr" only as a whole word: it is also part of "threat" and "chrome".
  if (containsAny(titleText, BAD_ROLE_PATTERNS) || /\bhr\b/.test(titleText)) {
    return 0;
  }

  if (
    containsAny(titleText, [
      "technical consultant",
      "solutions engineer",
      "implementation consultant",
    ])
  ) {
    return 17;
  }

  if (containsAny(titleText, TECH_ROLE_PATTERNS)) {
    return 20;
  }

  if (
    containsAny(titleText, [
      "product manager",
      "project manager",
      "delivery manager",
      "operations manager",
    ])
  ) {
    return 10;
  }

  if (containsAny(titleText, ["sales", "marketing", "growth", "founder", "ceo"])) {
    return 2;
  }

  return 5;
}

function scoreSeniority(data) {
  const basic = getBasicInfo(data);
  const headline = cleanText(basic.headline);
  const currentExpTitleText = joinItemsText(getCurrentExperienceItems(data), ["title"]);
  const titleText = `${headline} ${currentExpTitleText}`;

  if (containsAny(titleText, SENIORITY_JUNIOR_MID)) {
    return 15;
  }

  if (containsAny(titleText, SENIORITY_SENIOR)) {
    return 12;
  }

  if (containsAny(titleText, SENIORITY_HIGH)) {
    return 8;
  }

  if (containsAny(titleText, SENIORITY_MANAGER)) {
    return 6;
  }

  if (containsAny(titleText, SENIORITY_EXEC) || SENIORITY_EXEC_ACRONYMS.test(titleText)) {
    return 0;
  }

  if (containsAny(titleText, ["engineer", "developer", "administrator", "consultant"])) {
    return 14;
  }

  return 5;
}

function scoreLinkedinActivity(data) {
  const basic = getBasicInfo(data);

  const featuredCount = Array.isArray(data.featured) ? data.featured.length : 0;
  const hashtagsCount = Array.isArray(basic.creator_hashtags)
    ? basic.creator_hashtags.length
    : 0;
  const connectionCount = safeInt(basic.connection_count);
  const followerCount = safeInt(basic.follower_count);

  let score = 0;

  if (basic.is_premium) {
    score += 3;
  }

  if (basic.is_creator) {
    score += 3;
  }

  if (featuredCount > 0) {
    score += 2;
  }

  if (hashtagsCount > 0) {
    score += 2;
  }

  if (connectionCount >= 500 && connectionCount <= 3000) {
    score += 5;
  } else if (connectionCount >= 3001 && connectionCount <= 10000) {
    score += 4;
  } else if (connectionCount >= 10001 && connectionCount <= 25000) {
    score += 2;
  } else if (connectionCount > 25000) {
    score += 1;
  } else if (connectionCount >= 1 && connectionCount < 500) {
    score += 1;
  }

  if (followerCount >= 1000 && followerCount <= 15000) {
    score += 1;
  }

  return Math.min(score, 15);
}

function scoreGeo(data) {
  const basic = getBasicInfo(data);
  const location = basic.location || {};
  let countryCode = "";

  if (location && typeof location === "object") {
    countryCode = String(location.country_code || "").trim().toUpperCase();
  }

  const southAsiaSea = new Set(["IN", "LK", "PK", "BD", "NP", "PH", "ID", "VN", "TH", "MY"]);
  const africaLatam = new Set(["NG", "KE", "ZA", "GH", "EG", "BR", "AR", "MX", "CO", "CL", "PE"]);
  const easternEuMe = new Set(["PL", "RO", "UA", "RS", "BG", "TR", "AE", "SA", "QA"]);
  const ukEuCanadaAnz = new Set([
    "GB",
    "DE",
    "FR",
    "NL",
    "SE",
    "IE",
    "CA",
    "AU",
    "NZ",
    "ES",
    "IT",
    "BE",
    "DK",
    "FI",
    "NO",
  ]);

  if (southAsiaSea.has(countryCode)) {
    return 10;
  }

  if (africaLatam.has(countryCode)) {
    return 9;
  }

  if (easternEuMe.has(countryCode)) {
    return 8;
  }

  if (ukEuCanadaAnz.has(countryCode)) {
    return 6;
  }

  if (countryCode === "US") {
    return 5;
  }

  return 2;
}

function scoreProfileQuality(data) {
  const basic = getBasicInfo(data);
  let score = 0;

  if (basic.profile_picture_url) {
    score += 1;
  }

  if (cleanText(basic.about).length > 50) {
    score += 1;
  }

  if (basic.current_company) {
    score += 1;
  }

  if (getExperienceItems(data).length > 0) {
    score += 1;
  }

  if (basic.email) {
    score += 1;
  }

  return Math.min(score, 5);
}

function scorePenalties(data, productName, vendorCompanyName = null) {
  const basic = getBasicInfo(data);
  const currentCompany = cleanText(basic.current_company);
  const headline = cleanText(basic.headline);
  const about = cleanText(basic.about);
  const currentExpText = joinItemsText(getCurrentExperienceItems(data), [
    "title",
    "company",
    "description",
  ]);
  const pastExpText = joinItemsText(
    getExperienceItems(data).filter(
      (exp) => exp && typeof exp === "object" && exp.is_current !== true,
    ),
    ["title", "company", "description"],
  );
  const featuredText = joinItemsText(data.featured, ["title", "description"]);
  const allText = [headline, about, currentExpText, pastExpText, featuredText].join(" ");

  let penalty = 0;
  const notes = [];

  if (vendorCompanyName) {
    const vendor = cleanText(vendorCompanyName);

    if (vendor && currentCompany.includes(vendor)) {
      return { points: -100, note: "works for the vendor" };
    }

    if (vendor && pastExpText.includes(vendor)) {
      penalty -= 50;
      notes.push("used to work for the vendor");
    }
  }

  const titleText = `${headline} ${currentExpText}`;

  if (containsAny(titleText, ["recruiter", "talent acquisition", "human resources", " hr "])) {
    penalty -= 30;
    notes.push("recruiting or HR");
  }

  if (
    containsAny(titleText, [
      "account executive",
      "sales development",
      "business development",
      " bdr ",
      " sdr ",
    ])
  ) {
    penalty -= 15;
    notes.push("sales role");
  }

  if (productNearClientList(productName, allText)) {
    penalty -= 20;
    notes.push("product appears in a client list");
  }

  return { points: penalty, note: notes.join(", ") };
}

const ROLE_NOTES = {
  20: "technical role",
  17: "technical consulting role",
  10: "product, project or operations manager",
  5: "role not recognised",
  2: "sales, marketing or founder role",
  0: "recruiting, HR or sales development role",
};
const SENIORITY_NOTES = {
  15: "junior or mid level",
  14: "hands-on level",
  12: "senior",
  8: "lead or principal",
  6: "manager",
  5: "level not recognised",
  0: "director or executive",
};

/** The score with every part that went into it. The points always add up to the total. */
export function explainLeadScore(rawEnrichmentData, productName, vendorCompanyName = null) {
  const data = normalizeEnrichment(rawEnrichmentData);
  const basic = getBasicInfo(data);
  const countryPenalty = isPremiumCountryLocation(basic.location)
    ? 0
    : NON_PREMIUM_COUNTRY_PENALTY;
  const countryFactors = countryPenalty
    ? [{ label: "Country", points: countryPenalty, note: "not on the premium country list" }]
    : [];

  if (!productName) {
    return { total: DEFAULT_LEAD_SCORE + countryPenalty, factors: countryFactors };
  }

  const keyword = scoreKeywordMatch(data, productName);
  const roleScore = scoreRole(data);
  const seniorityScore = scoreSeniority(data);
  const activityScore = scoreLinkedinActivity(data);
  const geoScore = scoreGeo(data);
  const qualityScore = scoreProfileQuality(data);
  const penalty = scorePenalties(data, productName, vendorCompanyName);

  const factors = [
    { label: "Product evidence", points: keyword.points, max: 35, note: keyword.note },
    { label: "Role", points: roleScore, max: 20, note: ROLE_NOTES[roleScore] },
    { label: "Seniority", points: seniorityScore, max: 15, note: SENIORITY_NOTES[seniorityScore] },
    { label: "LinkedIn activity", points: activityScore, max: 15 },
    { label: "Location", points: geoScore, max: 10 },
    { label: "Profile completeness", points: qualityScore, max: 5 },
  ];

  if (penalty.points) {
    factors.push({ label: "Penalty", points: penalty.points, note: penalty.note });
  }

  const subtotal = factors.reduce((sum, factor) => sum + factor.points, 0);
  let total = subtotal;

  if (keyword.points < 10) {
    total = Math.min(total, 50);
  }

  const standardScore = Math.max(
    STANDARD_LEAD_SCORE_MIN,
    Math.min(LEAD_SCORE_MAX, Math.trunc(total)),
  );

  if (standardScore !== subtotal) {
    factors.push({
      label: "Limit",
      points: standardScore - subtotal,
      note:
        standardScore < subtotal
          ? "capped at 50 because there is little product evidence"
          : `cannot go below ${STANDARD_LEAD_SCORE_MIN}`,
    });
  }

  return { total: standardScore + countryPenalty, factors: [...factors, ...countryFactors] };
}

export function calculateLeadScore(rawEnrichmentData, productName, vendorCompanyName = null) {
  return explainLeadScore(rawEnrichmentData, productName, vendorCompanyName).total;
}

/** Explains a saved score, or returns null when it was not made by the current rules. */
export function explainSavedLeadScore(row) {
  if (isUnscoredLeadRow(row)) {
    return null;
  }

  const explanation = explainLeadScore(row.raw_enrichment_data, row.product_name);
  return explanation.total === Number(row.lead_score) ? explanation : null;
}

export function formatScoreExplanation(explanation) {
  return (explanation?.factors || [])
    .map(({ label, points, note }) => `${label} ${points}${note ? ` (${note})` : ""}`)
    .join("; ");
}

export function scoreLeadRow(row, {
  rawDataColumn = "raw_enrichment_data",
  productColumn = "product_name",
  vendorCompanyColumn = null,
  scoreColumn = "lead_score",
} = {}) {
  const vendorCompanyName = vendorCompanyColumn ? row?.[vendorCompanyColumn] : null;
  const score = calculateLeadScore(row?.[rawDataColumn], row?.[productColumn], vendorCompanyName);

  return {
    ...row,
    [scoreColumn]: score,
  };
}

/** A score is only meaningful when the profile data behind it was fetched. */
export function isUnscoredLeadRow(row) {
  return (
    row?.linkedin_enrichment_status === "failed" ||
    row?.linkedin_enrichment_status === "skipped" ||
    row?.lead_score === null
  );
}

export function scoreEnrichedLeadRow(row) {
  return row?.linkedin_enrichment_status === "success"
    ? scoreLeadRow(row)
    : { ...row, lead_score: null };
}

export function createLeadScoreSummary() {
  return {
    count: 0,
    totalScore: 0,
    average: null,
    min: null,
    max: null,
  };
}

export function mergeLeadScoreSummaries(currentSummary, nextSummary) {
  const current = currentSummary || createLeadScoreSummary();
  const next = nextSummary || createLeadScoreSummary();
  const count = Number(current.count || 0) + Number(next.count || 0);
  const totalScore = Number(current.totalScore || 0) + Number(next.totalScore || 0);

  if (!count) {
    return createLeadScoreSummary();
  }

  const minCandidates = [current.min, next.min].filter((value) => Number.isFinite(value));
  const maxCandidates = [current.max, next.max].filter((value) => Number.isFinite(value));

  return {
    count,
    totalScore,
    average: Number((totalScore / count).toFixed(1)),
    min: minCandidates.length ? Math.min(...minCandidates) : null,
    max: maxCandidates.length ? Math.max(...maxCandidates) : null,
  };
}

export function summarizeLeadScores(rows, scoreColumn = "lead_score") {
  const summary = createLeadScoreSummary();

  for (const row of Array.isArray(rows) ? rows : []) {
    if (row?.[scoreColumn] === null) {
      continue; // Not scored: must not pull the average towards zero.
    }

    const value = Number(row?.[scoreColumn]);
    const score = Number.isFinite(value) ? value : DEFAULT_LEAD_SCORE;

    summary.count += 1;
    summary.totalScore += score;
    summary.min = summary.min === null ? score : Math.min(summary.min, score);
    summary.max = summary.max === null ? score : Math.max(summary.max, score);
  }

  if (summary.count > 0) {
    summary.average = Number((summary.totalScore / summary.count).toFixed(1));
  }

  return summary;
}
