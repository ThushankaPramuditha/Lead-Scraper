import { requireEnv } from "./env.js";

const RAPIDAPI_HOST = "linkedin-scraper-api-real-time-fast-affordable.p.rapidapi.com";
const PROFILE_DETAIL_URL = `https://${RAPIDAPI_HOST}/profile/detail`;
const RETRYABLE_MESSAGE_PATTERN = /try again later|timeout|temporar/i;
const MAX_ATTEMPTS = 3;
const RAPIDAPI_REQUESTS_PER_MINUTE = 100;
const RAPIDAPI_REQUEST_INTERVAL_MS = Math.ceil(60000 / RAPIDAPI_REQUESTS_PER_MINUTE);

const TEXT_BASIC_INFO_FIELDS = [
  "fullname",
  "first_name",
  "last_name",
  "headline",
  "public_identifier",
  "profile_url",
  "profile_picture_url",
  "about",
  "background_picture_url",
  "primary_locale",
  "urn",
  "current_company",
  "current_company_urn",
  "current_company_url",
  "current_company_logo_url",
  "email",
];

const BOOLEAN_BASIC_INFO_FIELDS = [
  "is_creator",
  "is_influencer",
  "is_premium",
  "open_to_work",
  "show_follower_count",
  "memorialized",
  "is_top_voice",
  "is_verified",
];

const NUMBER_BASIC_INFO_FIELDS = [
  "created_timestamp",
  "follower_count",
  "connection_count",
];

function wait(milliseconds) {
  return new Promise((resolve) => {
    setTimeout(resolve, milliseconds);
  });
}

let rapidApiRateLimiterChain = Promise.resolve();
let nextRapidApiSlotAt = 0;

export async function acquireRapidApiSlot() {
  let releaseLock = null;
  const previousLock = rapidApiRateLimiterChain;
  rapidApiRateLimiterChain = new Promise((resolve) => {
    releaseLock = resolve;
  });

  await previousLock;

  const now = Date.now();
  const scheduledAt = Math.max(now, nextRapidApiSlotAt);
  nextRapidApiSlotAt = scheduledAt + RAPIDAPI_REQUEST_INTERVAL_MS;
  releaseLock();

  const waitMs = scheduledAt - now;

  if (waitMs > 0) {
    await wait(waitMs);
  }
}

function asText(value) {
  if (value === undefined || value === null) {
    return null;
  }

  const normalized = String(value).trim();
  return normalized || null;
}

function asBoolean(value) {
  if (typeof value === "boolean") {
    return value;
  }

  if (value === undefined || value === null || value === "") {
    return null;
  }

  if (value === "true") {
    return true;
  }

  if (value === "false") {
    return false;
  }

  return null;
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

export function extractLinkedInUsername(profileUrl) {
  const normalized = asText(profileUrl);

  if (!normalized) {
    return null;
  }

  try {
    const url = new URL(normalized);
    const segments = url.pathname
      .split("/")
      .map((segment) => segment.trim())
      .filter(Boolean);

    const inIndex = segments.findIndex((segment) => segment.toLowerCase() === "in");

    if (inIndex === -1 || !segments[inIndex + 1]) {
      return null;
    }

    return segments[inIndex + 1];
  } catch {
    return null;
  }
}

async function requestProfileDetail(username, { onAttemptStart, attempt } = {}) {
  const key = requireEnv("RAPIDAPI_KEY");
  const url = `${PROFILE_DETAIL_URL}?username=${encodeURIComponent(username)}`;

  await acquireRapidApiSlot();

  if (typeof onAttemptStart === "function") {
    onAttemptStart({
      attempt,
      username,
    });
  }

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
    const error = new Error(`LinkedIn enrichment returned invalid JSON for ${username}`);
    error.status = response.status;
    error.rawPayload = { text };
    error.retryable = shouldRetry({
      status: response.status,
      message: text,
    });
    throw error;
  }

  if (!response.ok) {
    const error = new Error(
      payload?.message || `LinkedIn enrichment failed with HTTP ${response.status}`,
    );
    error.status = response.status;
    error.rawPayload = payload;
    error.retryable = shouldRetry({
      status: response.status,
      message: payload?.message || "",
    });
    throw error;
  }

  if (payload?.success === false || !payload?.data) {
    const error = new Error(payload?.message || "LinkedIn enrichment returned no data");
    error.status = response.status;
    error.rawPayload = payload;
    error.retryable = shouldRetry({
      status: response.status,
      message: payload?.message || "",
    });
    throw error;
  }

  return payload;
}

export async function fetchLinkedInEnrichment(username, options = {}) {
  let lastError = null;

  for (let attempt = 1; attempt <= MAX_ATTEMPTS; attempt += 1) {
    try {
      return await requestProfileDetail(username, {
        ...options,
        attempt,
      });
    } catch (error) {
      lastError = error;

      if (!error?.retryable || attempt === MAX_ATTEMPTS) {
        break;
      }

      await wait(attempt * 800);
    }
  }

  throw lastError || new Error(`LinkedIn enrichment failed for ${username}`);
}

export function mapLinkedInEnrichment({
  rawPayload,
  username,
  status = "success",
  errorMessage = null,
}) {
  const data =
    rawPayload?.data && typeof rawPayload.data === "object" ? rawPayload.data : {};
  const basicInfo =
    data.basic_info && typeof data.basic_info === "object" ? data.basic_info : {};

  const columns = {
    linkedin_username: asText(username) || asText(basicInfo.public_identifier),
    linkedin_enrichment_status: status,
    linkedin_enrichment_error: asText(errorMessage),
    linkedin_enriched_at: new Date().toISOString(),
    linkedin_location_data: basicInfo.location ?? null,
    linkedin_creator_hashtags: basicInfo.creator_hashtags ?? null,
    linkedin_top_education_school: basicInfo.top_education_school ?? null,
    linkedin_top_skills: basicInfo.top_skills ?? null,
    linkedin_experience_data: data.experience ?? null,
    linkedin_education_data: data.education ?? null,
    linkedin_featured_data: data.featured ?? null,
    linkedin_causes_data: data.causes ?? null,
    raw_enrichment_data: rawPayload ?? null,
  };

  TEXT_BASIC_INFO_FIELDS.forEach((field) => {
    columns[`linkedin_${field}`] = asText(basicInfo[field]);
  });

  BOOLEAN_BASIC_INFO_FIELDS.forEach((field) => {
    columns[`linkedin_${field}`] = asBoolean(basicInfo[field]);
  });

  NUMBER_BASIC_INFO_FIELDS.forEach((field) => {
    columns[`linkedin_${field}`] = asNumber(basicInfo[field]);
  });

  const extraSections = {};

  Object.entries(data).forEach(([key, value]) => {
    if (
      key === "basic_info" ||
      key === "experience" ||
      key === "education" ||
      key === "featured" ||
      key === "causes"
    ) {
      return;
    }

    extraSections[key] = value;
  });

  columns.linkedin_extra_sections_data = Object.keys(extraSections).length
    ? extraSections
    : null;

  return columns;
}

export function buildLinkedInEnrichmentFailure({
  username,
  errorMessage,
  rawPayload = null,
  status = "failed",
}) {
  return mapLinkedInEnrichment({
    rawPayload:
      rawPayload ||
      {
        success: false,
        message: errorMessage,
        data: null,
      },
    username,
    status,
    errorMessage,
  });
}
