import { requireEnv } from "./env.js";

const GOLOGIN_API_BASE = "https://api.gologin.com";
const PROFILES_URL = `${GOLOGIN_API_BASE}/browser/v2`;
// GoLogin fixes the page size at 30 and ignores a limit parameter.
const PROFILES_PAGE_SIZE = 30;
const MAX_PROFILE_PAGES = 40;

function asText(value) {
  if (value === undefined || value === null) {
    return null;
  }

  const normalized = String(value).trim();
  return normalized || null;
}

const HTML_ENTITIES = {
  "&nbsp;": " ",
  "&amp;": "&",
  "&lt;": "<",
  "&gt;": ">",
  "&quot;": '"',
  "&#39;": "'",
};

// GoLogin stores notes as rich text, so strip the markup before showing them.
function stripHtml(value) {
  const raw = asText(value);

  if (!raw) {
    return null;
  }

  const withoutTags = raw.replace(/<[^>]*>/g, " ");
  const decoded = withoutTags.replace(
    /&nbsp;|&amp;|&lt;|&gt;|&quot;|&#39;/g,
    (entity) => HTML_ENTITIES[entity] || entity,
  );

  return asText(decoded.replace(/\s+/g, " "));
}

const OS_LABELS = {
  win: "Windows",
  mac: "macOS",
  lin: "Linux",
  android: "Android",
};

function sanitizeProfile(profile) {
  const name = asText(profile?.name) || "Unnamed profile";
  const os = asText(profile?.os);
  const proxyMode = asText(profile?.proxy?.mode) || asText(profile?.proxyType);
  const proxyCountry =
    asText(profile?.proxy?.country) || asText(profile?.proxyRegion) || null;
  const hasProxy = Boolean(proxyMode) && proxyMode.toLowerCase() !== "none";

  return {
    id: asText(profile?.id),
    name,
    notes: stripHtml(profile?.notes),
    role: asText(profile?.role),
    os,
    osLabel: os ? OS_LABELS[os.toLowerCase()] || os : null,
    browserType: asText(profile?.browserType),
    proxyMode: hasProxy ? proxyMode : null,
    proxyCountry: hasProxy ? proxyCountry : null,
    canBeRunning: profile?.canBeRunning !== false,
    runDisabledReason: asText(profile?.runDisabledReason),
    createdAt: asText(profile?.createdAt),
    lastActivity: asText(profile?.lastActivity),
    label: [name, os ? OS_LABELS[os.toLowerCase()] || os : null]
      .filter(Boolean)
      .join(" · "),
  };
}

async function fetchProfilePage(token, page) {
  const response = await fetch(`${PROFILES_URL}?page=${encodeURIComponent(page)}`, {
    headers: {
      Accept: "application/json",
      Authorization: `Bearer ${token}`,
      "Content-Type": "application/json",
    },
    cache: "no-store",
  });
  const text = await response.text();

  if (!response.ok) {
    throw new Error(
      `GoLogin profile lookup failed with HTTP ${response.status}: ${text.slice(0, 200)}`,
    );
  }

  try {
    return JSON.parse(text);
  } catch {
    throw new Error("GoLogin profile lookup returned invalid JSON");
  }
}

export async function loadGoLoginProfiles() {
  const token = requireEnv("GOLOGIN_API_KEY");
  const firstPage = await fetchProfilePage(token, 1);

  if (!Array.isArray(firstPage?.profiles)) {
    throw new Error("GoLogin profile lookup did not return a profile list");
  }

  const totalCount = Number(firstPage.allProfilesCount);
  const knownTotal = Number.isFinite(totalCount) && totalCount > 0 ? totalCount : null;
  const totalPages = knownTotal
    ? Math.min(Math.ceil(knownTotal / PROFILES_PAGE_SIZE), MAX_PROFILE_PAGES)
    : 1;
  const remainingPages = [];

  for (let page = 2; page <= totalPages; page += 1) {
    remainingPages.push(page);
  }

  const laterPages = await Promise.all(
    remainingPages.map((page) => fetchProfilePage(token, page)),
  );
  const seenIds = new Set();
  const items = [];

  [firstPage, ...laterPages].forEach((payload) => {
    const profiles = Array.isArray(payload?.profiles) ? payload.profiles : [];

    profiles.forEach((profile) => {
      const sanitized = sanitizeProfile(profile);

      if (!sanitized.id || seenIds.has(sanitized.id)) {
        return;
      }

      seenIds.add(sanitized.id);
      items.push(sanitized);
    });
  });

  items.sort((left, right) => left.name.localeCompare(right.name, undefined, { numeric: true }));

  return {
    fetchedAt: new Date().toISOString(),
    totalCount: knownTotal ?? items.length,
    count: items.length,
    items,
  };
}
