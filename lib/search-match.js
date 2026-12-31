import {
  salesNavSearchQueryFromUrl,
  splitSalesNavFilters,
  splitTopLevel,
} from "./salesnav-chunker.js";

// Compares a lead with the search that found it. Only filters that a profile can
// prove are checked; when the evidence is missing or vague the answer is
// "unknown", because a wrong flag costs more trust than a missing one.
export const SEARCH_MATCH_COLUMNS = [
  "job_title",
  "company_name",
  "location",
  "linkedin_enrichment_status",
  "linkedin_headline",
  "linkedin_location_data",
  "linkedin_current_company",
  "linkedin_current_company_urn",
  "linkedin_current_company_url",
  "linkedin_experience_data",
];

const CHECKS = {
  CURRENT_COMPANY: { label: "Company", compare: compareCompany, current: currentCompanyNames },
  CURRENT_TITLE: { label: "Job title", compare: compareTitle, current: currentTitles },
  REGION: { label: "Location", compare: compareRegion, current: currentLocation },
};

const TITLE_WORDS = {
  vp: "vice president",
  svp: "senior vice president",
  evp: "executive vice president",
  avp: "assistant vice president",
  ceo: "chief executive officer",
  cto: "chief technology officer",
  cfo: "chief financial officer",
  coo: "chief operating officer",
  cio: "chief information officer",
  cmo: "chief marketing officer",
  ciso: "chief information security officer",
  technical: "technology",
  sr: "senior",
  jr: "junior",
  mgr: "manager",
  hr: "human resources",
  it: "information technology",
};
const TITLE_FILLER = new Set(["of", "the", "and", "for", "at", "in", "a", "to"]);
const COMPANY_FILLER = new Set([
  "inc", "llc", "ltd", "limited", "corp", "corporation", "co", "company", "plc", "gmbh", "the",
]);

function normalize(value) {
  return String(value ?? "")
    .normalize("NFKD")
    .replace(/\p{M}/gu, "")
    .toLowerCase()
    .replace(/[^\p{L}\p{N}]+/gu, " ")
    .trim();
}

const COUNTRY_CODES = buildCountryCodes();

function buildCountryCodes() {
  const names = new Intl.DisplayNames(["en"], { type: "region", fallback: "none" });
  const letters = [..."ABCDEFGHIJKLMNOPQRSTUVWXYZ"];
  const codes = new Map();

  for (const first of letters) {
    for (const second of letters) {
      const name = names.of(first + second);
      if (name && !codes.has(normalize(name))) {
        codes.set(normalize(name), first + second);
      }
    }
  }

  Object.entries({
    uk: "GB",
    "united kingdom": "GB",
    usa: "US",
    "united states": "US",
    "united states of america": "US",
    uae: "AE",
    turkey: "TR",
    turkiye: "TR",
    "czech republic": "CZ",
    czechia: "CZ",
    "hong kong": "HK",
    "hong kong sar": "HK",
    macedonia: "MK",
    "bosnia and herzegovina": "BA",
  }).forEach(([name, code]) => codes.set(name, code));

  return codes;
}

function decode(value) {
  try {
    return decodeURIComponent(value);
  } catch {
    return value;
  }
}

function parseValue(expression) {
  const fields = Object.fromEntries(
    splitTopLevel(expression.slice(1, -1)).map((part) => {
      const separator = part.indexOf(":");
      return [part.slice(0, separator), decode(part.slice(separator + 1))];
    }),
  );

  return {
    id: fields.id || null,
    text: fields.text || "",
    excluded: fields.selectionType === "EXCLUDED",
  };
}

function filterName(type) {
  const text = type.toLowerCase().replaceAll("_", " ").replace("linkedin", "LinkedIn");
  return text.charAt(0).toUpperCase() + text.slice(1);
}

/** The filters of a Sales Navigator search, or null when the link has none. */
export function parseSearchCriteria(searchUrl) {
  try {
    const { filters } = splitSalesNavFilters(salesNavSearchQueryFromUrl(searchUrl));
    const checks = [];
    const unchecked = [];

    for (const expression of filters) {
      const [, type, values] = expression.match(/^\(type:([^,()]+),values:List\((.*)\)\)$/s) || [];

      if (!type) {
        continue;
      }

      if (CHECKS[type]) {
        checks.push({ type, values: splitTopLevel(values).map(parseValue) });
      } else {
        unchecked.push(filterName(type));
      }
    }

    return { checks, unchecked };
  } catch {
    return null;
  }
}

function currentExperience(row) {
  const items = row.linkedin_experience_data;
  return Array.isArray(items) ? items.filter((item) => item?.is_current === true) : [];
}

function unique(values) {
  return [...new Set(values.map((value) => String(value ?? "").trim()).filter(Boolean))];
}

function currentCompanyNames(row) {
  return unique([
    row.linkedin_current_company,
    ...currentExperience(row).map((item) => item.company),
    row.company_name,
  ]);
}

function organizationId(value) {
  return String(value ?? "").match(/(?:organization:|company:|\/company\/|^)(\d+)\/?$/)?.[1] || null;
}

function currentCompanyIds(row) {
  return [
    row.linkedin_current_company_urn,
    row.linkedin_current_company_url,
    ...currentExperience(row).flatMap((item) => [
      item.company_urn,
      item.company_id,
      item.company_url,
      item.company_linkedin_url,
    ]),
  ]
    .map(organizationId)
    .filter(Boolean);
}

function companyWords(name) {
  return normalize(String(name ?? "").replace(/\([^)]*\)/g, " "))
    .split(" ")
    .filter((word) => word && !COMPANY_FILLER.has(word))
    .join(" ");
}

function compareCompany(row, value) {
  const id = organizationId(value.id);
  const ids = currentCompanyIds(row);

  if (id && ids.includes(id)) {
    return true;
  }

  const wanted = companyWords(value.text);
  const names = currentCompanyNames(row).map(companyWords).filter(Boolean);

  if (!wanted || !names.length) {
    return null;
  }

  // "Amazon" and "Amazon Web Services" count as the same employer when including
  // a company, but only the exact name counts when excluding one.
  return names.some(
    (name) =>
      name === wanted ||
      (!value.excluded && (` ${name} `.includes(` ${wanted} `) || ` ${wanted} `.includes(` ${name} `))),
  );
}

function currentTitles(row) {
  return unique([...currentExperience(row).map((item) => item.title), row.job_title]);
}

function titleWords(title) {
  return normalize(title)
    .split(" ")
    .flatMap((word) => (TITLE_WORDS[word] || word).split(" "))
    .filter((word) => word && !TITLE_FILLER.has(word));
}

function compareTitle(row, value) {
  if (!value.text || /\b(?:AND|NOT)\b/.test(value.text)) {
    return null;
  }

  const titles = currentTitles(row);

  if (!titles.length) {
    return null;
  }

  const candidates = [...titles, ...(value.excluded ? [] : [row.linkedin_headline])].map(
    (title) => new Set(titleWords(title)),
  );
  const alternatives = value.text
    .split(/\bOR\b/)
    .map(titleWords)
    .filter((words) => words.length);

  return alternatives.length
    ? alternatives.some((words) =>
        candidates.some((candidate) => words.every((word) => candidate.has(word))),
      )
    : null;
}

function currentLocation(row) {
  const data = row.linkedin_location_data;
  const full =
    data && typeof data === "object" ? data.full || [data.city, data.country].filter(Boolean).join(", ") : data;
  return unique([full, row.location]).slice(0, 1);
}

function lastPart(text) {
  return String(text ?? "").split(",").pop();
}

function countryOfLead(row) {
  const data = row.linkedin_location_data;
  const code = String((data && typeof data === "object" && data.country_code) || "").toUpperCase();

  return (
    (code === "UK" ? "GB" : code) ||
    COUNTRY_CODES.get(normalize(data?.country)) ||
    COUNTRY_CODES.get(normalize(lastPart(row.location))) ||
    null
  );
}

function compareRegion(row, value) {
  const leadCountry = countryOfLead(row);
  const wholeCountry = COUNTRY_CODES.get(normalize(value.text));

  if (!leadCountry) {
    return null;
  }

  if (wholeCountry) {
    return wholeCountry === leadCountry;
  }

  const partOf = value.text.includes(",") && COUNTRY_CODES.get(normalize(lastPart(value.text)));

  if (partOf && partOf !== leadCountry) {
    return false;
  }

  // Cities, metro areas and groups such as EMEA: only an exact mention is proof.
  const place = normalize(value.text);
  const known = [...currentLocation(row), row.location].map(normalize);
  return place && known.some((text) => ` ${text} `.includes(` ${place} `)) ? true : null;
}

function list(values, limit = 3) {
  const shown = values.slice(0, limit).join(", ");
  return values.length > limit ? `${shown} or ${values.length - limit} more` : shown;
}

function checkFilter(row, { type, values }) {
  const { label, compare, current } = CHECKS[type];
  const now = list(current(row), 2) || "unknown";
  const included = values.filter((value) => !value.excluded);
  const hit = values.find((value) => value.excluded && compare(row, value) === true);

  if (hit) {
    return { label, result: "mismatch", note: `${label}: ${now}, but the search excludes ${hit.text}` };
  }

  if (!included.length) {
    const sure = values.every((value) => compare(row, value) === false);
    return { label, result: sure ? "match" : "unknown", note: `${label}: ${now}` };
  }

  const results = included.map((value) => compare(row, value));

  if (results.includes(true)) {
    return { label, result: "match", note: `${label}: ${now}` };
  }

  const asked = list(included.map((value) => value.text || value.id));
  return results.includes(null)
    ? { label, result: "unknown", note: `${label}: ${now}. Could not compare with ${asked}` }
    : { label, result: "mismatch", note: `${label}: ${now}, but the search asked for ${asked}` };
}

/** Returns `match`, `mismatch` or `unknown`, with a note for every filter checked. */
export function matchLeadToSearch(row, criteria) {
  if (row.linkedin_enrichment_status !== "success") {
    return { status: "unknown", checks: [], reason: "The profile could not be loaded" };
  }

  if (!criteria?.checks.length) {
    return {
      status: "unknown",
      checks: [],
      reason: "The search has no company, job title or location filter to compare",
    };
  }

  const checks = criteria.checks.map((check) => checkFilter(row, check));
  const mismatches = checks.filter((check) => check.result === "mismatch");
  const status = mismatches.length
    ? "mismatch"
    : checks.some((check) => check.result === "match")
      ? "match"
      : "unknown";
  const relevant = mismatches.length
    ? mismatches
    : checks.filter((check) => check.result === "unknown");

  return { status, checks, reason: relevant.map((check) => check.note).join("; ") };
}
