import { supabaseGet, supabaseGetWithCount, supabaseInsertRows } from "../lib/supabase-rest.js";

const TABLE_NAME = "Leads_autoscrape";
const ID_COLUMN = "id";
const PRODUCT_ID_COLUMN = "product_id";
const RAW_DATA_COLUMN = "raw_enrichment_data";
const SCORE_COLUMN = "lead_score";
const PRODUCT_COLUMN = "product_name";
const OPEN_PROFILE_COLUMN = "open_profile";
const VENDOR_COMPANY_COLUMN = null;

const FETCH_BATCH_SIZE = Number.parseInt(process.env.LEAD_SCORE_FETCH_BATCH_SIZE || "500", 10);
const UPDATE_BATCH_SIZE = Number.parseInt(process.env.LEAD_SCORE_UPDATE_BATCH_SIZE || "250", 10);
const DRY_RUN = process.argv.includes("--dry-run");
const ONLY_UNSCORED = !process.argv.includes("--all");

const limitArg = process.argv.find((arg) => arg.startsWith("--limit="));
const LIMIT = limitArg ? Number.parseInt(limitArg.split("=").at(-1) || "", 10) : null;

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
const NON_PREMIUM_COUNTRY_PENALTY = -1000;
const LEAD_SCORE_MAX = 100;
const PREMIUM_COUNTRY_CODES = new Set([
  "AL", "AD", "AU", "AT", "BE", "BA", "BR", "BG", "CA",
  "HR", "CY", "CZ", "DK", "EE", "FI", "FR", "GE", "DE",
  "GR", "HU", "IS", "IE", "IL", "IT", "JP", "LV", "LI",
  "LT", "LU", "MT", "MD", "MC", "ME", "NL", "MK", "NO",
  "PL", "PT", "RO", "SM", "RS", "SG", "SK", "SI", "ES",
  "SE", "CH", "TR", "GB", "US", "AE",
]);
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
    return PREMIUM_COUNTRY_CODES.has(countryCode);
  }

  if (!countryText) {
    return false;
  }

  if (PREMIUM_COUNTRY_NAMES.has(countryText)) {
    return true;
  }

  return [...PREMIUM_COUNTRY_NAMES].some((countryName) => {
    const escapedName = countryName.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
    return new RegExp(`(^|[^a-z])${escapedName}([^a-z]|$)`, "i").test(countryText);
  });
}

function regexProduct(productName) {
  const trimmed = String(productName || "").trim();
  if (!trimmed) {
    return "";
  }

  const escaped = trimmed.toLowerCase().replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
  return `(?<![a-z0-9])${escaped}(?![a-z0-9])`;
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

  const contextRe = USAGE_CONTEXT_WORDS.map((word) =>
    word.replace(/[.*+?^${}()|[\]\\]/g, "\\$&"),
  ).join("|");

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

  const clientRe = CLIENT_LIST_PATTERNS.map((word) =>
    word.replace(/[.*+?^${}()|[\]\\]/g, "\\$&"),
  ).join("|");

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

  if (productInText(productName, currentExpTitleText)) {
    locationScore = 22;
  } else if (productInText(productName, currentExpDescText)) {
    locationScore = 20;
  } else if (productInText(productName, headline)) {
    locationScore = 17;
  } else if (productInText(productName, about)) {
    locationScore = 14;
  } else if (productInText(productName, projectsText)) {
    locationScore = 12;
  } else if (productInText(productName, pastExpText)) {
    locationScore = 8;
  } else if (productInText(productName, featuredText)) {
    locationScore = 5;
  } else if (productInText(productName, hashtagsText)) {
    locationScore = 3;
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
  return Math.min(locationScore + contextBonus, 35);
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

  const isPremium = Boolean(basic.is_premium);
  const isCreator = Boolean(basic.is_creator);
  const featuredCount = Array.isArray(data.featured) ? data.featured.length : 0;
  const hashtagsCount = Array.isArray(basic.creator_hashtags)
    ? basic.creator_hashtags.length
    : 0;
  const connectionCount = safeInt(basic.connection_count);
  const followerCount = safeInt(basic.follower_count);

  let score = 0;

  if (isPremium) {
    score += 3;
  }

  if (isCreator) {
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

  if (vendorCompanyName) {
    const vendor = cleanText(vendorCompanyName);

    if (vendor && currentCompany.includes(vendor)) {
      return -100;
    }

    if (vendor && pastExpText.includes(vendor)) {
      penalty -= 50;
    }
  }

  const titleText = `${headline} ${currentExpText}`;

  if (containsAny(titleText, ["recruiter", "talent acquisition", "human resources", " hr "])) {
    penalty -= 30;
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
  }

  if (productNearClientList(productName, allText)) {
    penalty -= 20;
  }

  return penalty;
}

function calculateLeadScore(rawEnrichmentData, productName, vendorCompanyName = null) {
  const data = normalizeEnrichment(rawEnrichmentData);
  const basic = getBasicInfo(data);
  const countryPenalty = isPremiumCountryLocation(basic.location)
    ? 0
    : NON_PREMIUM_COUNTRY_PENALTY;

  if (!data || !productName) {
    return countryPenalty;
  }

  const keywordScore = scoreKeywordMatch(data, productName);
  const roleScore = scoreRole(data);
  const seniorityScore = scoreSeniority(data);
  const activityScore = scoreLinkedinActivity(data);
  const geoScore = scoreGeo(data);
  const qualityScore = scoreProfileQuality(data);
  const penaltyScore = scorePenalties(data, productName, vendorCompanyName);

  let total =
    keywordScore +
    roleScore +
    seniorityScore +
    activityScore +
    geoScore +
    qualityScore +
    penaltyScore;

  if (keywordScore < 10) {
    total = Math.min(total, 50);
  }

  const standardScore = Math.max(
    STANDARD_LEAD_SCORE_MIN,
    Math.min(LEAD_SCORE_MAX, Math.trunc(total)),
  );

  return standardScore + countryPenalty;
}

async function fetchBatch(lastSeenId, limit) {
  const columns = [
    ID_COLUMN,
    PRODUCT_ID_COLUMN,
    OPEN_PROFILE_COLUMN,
    RAW_DATA_COLUMN,
    PRODUCT_COLUMN,
    SCORE_COLUMN,
  ];

  if (VENDOR_COMPANY_COLUMN) {
    columns.push(VENDOR_COMPANY_COLUMN);
  }

  const query = new URLSearchParams({
    select: columns.join(","),
    order: `${ID_COLUMN}.asc`,
    limit: String(limit),
  });

  if (ONLY_UNSCORED) {
    query.set(SCORE_COLUMN, "eq.0");
  }

  if (lastSeenId !== null) {
    query.set(ID_COLUMN, `gt.${lastSeenId}`);
  }

  return supabaseGet(TABLE_NAME, query.toString());
}

async function fetchTargetCount() {
  const query = new URLSearchParams({
    select: ID_COLUMN,
    limit: "1",
  });

  if (ONLY_UNSCORED) {
    query.set(SCORE_COLUMN, "eq.0");
  }

  const { totalCount } = await supabaseGetWithCount(TABLE_NAME, query.toString());
  return totalCount ?? null;
}

async function updateScores(rows) {
  return supabaseInsertRows(TABLE_NAME, rows, {
    upsert: true,
    onConflict: ID_COLUMN,
  });
}

function buildUpdateRows(rows) {
  return rows.map((row) => {
    const vendorCompanyName = VENDOR_COMPANY_COLUMN ? row[VENDOR_COMPANY_COLUMN] : null;
    const score = calculateLeadScore(row[RAW_DATA_COLUMN], row[PRODUCT_COLUMN], vendorCompanyName);

    return {
      [ID_COLUMN]: row[ID_COLUMN],
      [PRODUCT_ID_COLUMN]: row[PRODUCT_ID_COLUMN],
      [OPEN_PROFILE_COLUMN]: row[OPEN_PROFILE_COLUMN],
      [SCORE_COLUMN]: score,
    };
  });
}

async function main() {
  const totalTargetCount = await fetchTargetCount();

  console.log(
    JSON.stringify(
      {
        table: TABLE_NAME,
        dryRun: DRY_RUN,
        onlyUnscored: ONLY_UNSCORED,
        fetchBatchSize: FETCH_BATCH_SIZE,
        updateBatchSize: UPDATE_BATCH_SIZE,
        limit: LIMIT,
        targetCount: totalTargetCount,
      },
      null,
      2,
    ),
  );

  let lastSeenId = null;
  let processed = 0;
  let updated = 0;

  while (true) {
    const remaining = LIMIT === null ? FETCH_BATCH_SIZE : Math.min(FETCH_BATCH_SIZE, LIMIT - processed);
    if (remaining <= 0) {
      break;
    }

    const rows = await fetchBatch(lastSeenId, remaining);
    if (!Array.isArray(rows) || rows.length === 0) {
      break;
    }

    const updates = buildUpdateRows(rows);
    lastSeenId = rows.at(-1)?.[ID_COLUMN] ?? lastSeenId;
    processed += updates.length;

    if (DRY_RUN) {
      console.log(
        JSON.stringify(
          {
            lastSeenId,
            batchSize: updates.length,
            samples: updates.slice(0, 5),
          },
          null,
          2,
        ),
      );
    } else {
      for (let index = 0; index < updates.length; index += UPDATE_BATCH_SIZE) {
        const chunk = updates.slice(index, index + UPDATE_BATCH_SIZE);
        await updateScores(chunk);
        updated += chunk.length;
      }

      console.log(
        JSON.stringify(
          {
            lastSeenId,
            batchSize: updates.length,
            processed,
            updated,
          },
          null,
          2,
        ),
      );
    }

  }

  console.log(
    JSON.stringify(
      {
        done: true,
        processed,
        updated,
      },
      null,
      2,
    ),
  );
}

main().catch((error) => {
  console.error(error);
  process.exitCode = 1;
});
