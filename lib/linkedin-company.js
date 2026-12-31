import { acquireRapidApiSlot } from "./linkedin-enrichment.js";
import { requireEnv } from "./env.js";

const RAPIDAPI_HOST = "linkedin-scraper-api-real-time-fast-affordable.p.rapidapi.com";
const COMPANY_DETAIL_URL = `https://${RAPIDAPI_HOST}/companies/detail`;
const RETRYABLE_MESSAGE_PATTERN = /try again later|timeout|temporar/i;
const MAX_ATTEMPTS = 3;

function wait(milliseconds) {
  return new Promise((resolve) => {
    setTimeout(resolve, milliseconds);
  });
}

function asText(value) {
  if (value === undefined || value === null) {
    return null;
  }

  const normalized = String(value).trim();
  return normalized || null;
}

function asNumber(value) {
  if (value === undefined || value === null || value === "") {
    return null;
  }

  const normalized = Number(value);
  return Number.isFinite(normalized) ? normalized : null;
}

function shouldRetry({ status, message }) {
  return status === 429 || status >= 500 || RETRYABLE_MESSAGE_PATTERN.test(message || "");
}

/**
 * Accepts a full LinkedIn company URL or a bare slug and returns the canonical
 * company URL. Returns null when the input cannot be read as a company page.
 */
export function normalizeCompanyUrl(input) {
  const raw = asText(input);

  if (!raw) {
    return null;
  }

  // A bare slug like "zeebroo" or "some-company". LinkedIn slugs never contain
  // spaces, so anything else falls through and is rejected as a bad URL.
  if (!raw.includes("/") && !raw.includes(".")) {
    return /^[a-z0-9][a-z0-9_-]*$/i.test(raw)
      ? `https://www.linkedin.com/company/${raw}/`
      : null;
  }

  const withProtocol = /^https?:\/\//i.test(raw) ? raw : `https://${raw}`;

  let url;

  try {
    url = new URL(withProtocol);
  } catch {
    return null;
  }

  if (!/(^|\.)linkedin\.com$/i.test(url.hostname)) {
    return null;
  }

  const segments = url.pathname
    .split("/")
    .map((segment) => segment.trim())
    .filter(Boolean);
  const companyIndex = segments.findIndex((segment) =>
    ["company", "school", "showcase"].includes(segment.toLowerCase()),
  );

  if (companyIndex === -1 || !segments[companyIndex + 1]) {
    return null;
  }

  const slug = segments[companyIndex + 1];
  return `https://www.linkedin.com/${segments[companyIndex].toLowerCase()}/${slug}/`;
}

async function requestCompanyDetail(identifier) {
  const key = requireEnv("RAPIDAPI_KEY");
  const url = `${COMPANY_DETAIL_URL}?identifier=${encodeURIComponent(identifier)}`;

  await acquireRapidApiSlot();

  const response = await fetch(url, {
    headers: {
      Accept: "application/json",
      "Content-Type": "application/json",
      "x-rapidapi-host": RAPIDAPI_HOST,
      "x-rapidapi-key": key,
    },
    cache: "no-store",
  });
  const text = await response.text();

  let payload;

  try {
    payload = JSON.parse(text);
  } catch {
    const error = new Error("The company lookup returned invalid JSON");
    error.status = response.status;
    error.retryable = shouldRetry({ status: response.status, message: text });
    throw error;
  }

  if (!response.ok) {
    const error = new Error(
      payload?.message || `The company lookup failed with HTTP ${response.status}`,
    );
    error.status = response.status;
    error.retryable = shouldRetry({
      status: response.status,
      message: payload?.message || "",
    });
    throw error;
  }

  if (payload?.success === false || !payload?.data) {
    const error = new Error(
      payload?.message || "No LinkedIn company was found for that URL",
    );
    error.status = response.status;
    error.retryable = shouldRetry({
      status: response.status,
      message: payload?.message || "",
    });
    throw error;
  }

  return payload;
}

export function mapCompanyDetail(rawPayload, { companyUrl = null } = {}) {
  const data = rawPayload?.data && typeof rawPayload.data === "object" ? rawPayload.data : {};
  const basicInfo =
    data.basic_info && typeof data.basic_info === "object" ? data.basic_info : {};
  const media = data.media && typeof data.media === "object" ? data.media : {};
  const stats = data.stats && typeof data.stats === "object" ? data.stats : {};
  const headquarters =
    data.locations?.headquarters && typeof data.locations.headquarters === "object"
      ? data.locations.headquarters
      : {};
  const industries = Array.isArray(basicInfo.industries)
    ? basicInfo.industries.map((entry) => asText(entry)).filter(Boolean)
    : [];
  const location = [headquarters.city, headquarters.state, headquarters.country]
    .map((part) => asText(part))
    .filter(Boolean)
    .join(", ");

  return {
    companyUrn: asText(data.company_urn),
    name: asText(basicInfo.name),
    universalName: asText(basicInfo.universal_name),
    linkedinUrl: asText(basicInfo.linkedin_url) || asText(companyUrl),
    logoUrl: asText(media.logo_url),
    coverUrl: asText(media.cover_url),
    tagline: asText(data.tagline),
    description: asText(basicInfo.description),
    website: asText(basicInfo.website),
    industries,
    followerCount: asNumber(stats.follower_count),
    employeeCount: asNumber(stats.employee_count),
    location: location || null,
    isVerified: basicInfo.is_verified === true,
  };
}

export async function resolveLinkedInCompany(input) {
  const companyUrl = normalizeCompanyUrl(input);

  if (!companyUrl) {
    const error = new Error(
      "Enter a LinkedIn company URL, for example https://www.linkedin.com/company/zeebroo/",
    );
    error.status = 400;
    throw error;
  }

  let lastError = null;

  for (let attempt = 1; attempt <= MAX_ATTEMPTS; attempt += 1) {
    try {
      const payload = await requestCompanyDetail(companyUrl);
      const company = mapCompanyDetail(payload, { companyUrl });

      if (!company.companyUrn || !company.name) {
        const error = new Error(`No LinkedIn company was found at ${companyUrl}`);
        error.status = 404;
        throw error;
      }

      return company;
    } catch (error) {
      lastError = error;

      if (!error?.retryable || attempt === MAX_ATTEMPTS) {
        break;
      }

      await wait(attempt * 800);
    }
  }

  throw lastError || new Error("The company lookup failed");
}
