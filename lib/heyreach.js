import { optionalEnv, requireEnv } from "./env.js";

const AUTH_URL = "https://api.heyreach.io/api/TokenAuth/Authenticate";
const SCRAPE_URL =
  "https://api.heyreach.io/api/LinkedInSearch/CreateLinkedInSalesNavigatorLeadsSearch";
const ACCOUNTS_URL =
  "https://api.heyreach.io/api/LinkedInAccount/GetLinkedInAccountsForTennant";
const LISTS_URL = "https://api.heyreach.io/api/LinkedInUserList/GetPaginatedLists";
const PUBLIC_LIST_URL = "https://api.heyreach.io/api/public/list/GetLeadsFromList";
const DEFAULT_ORG_UNIT_ID = optionalEnv("HEYREACH_ORG_UNIT_ID", "89701");
const DEFAULT_LIST_STATUS_POLL_INTERVAL_MS = 10000;
const DEFAULT_LIST_STATUS_MAX_PAGES = 5;
const LIST_STATUS_COMPLETION_TOLERANCE = 1;

function shellEscape(value) {
  return `'${String(value).replaceAll("'", `'\"'\"'`)}'`;
}

function buildCurlCommand(url, { method = "GET", headers = {}, payload = null } = {}) {
  const parts = ["curl", shellEscape(url), "-X", method];

  Object.entries(headers).forEach(([key, value]) => {
    parts.push("-H", shellEscape(`${key}: ${value}`));
  });

  if (payload !== null && payload !== undefined) {
    parts.push("--data-raw", shellEscape(JSON.stringify(payload)));
  }

  return parts.join(" ");
}

async function parseJsonResponse(response, url) {
  const text = await response.text();

  if (!response.ok) {
    const error = new Error(`Request to ${url} failed with HTTP ${response.status}: ${text}`);
    error.status = response.status;
    throw error;
  }

  try {
    return JSON.parse(text);
  } catch {
    throw new Error(`Response from ${url} was not valid JSON`);
  }
}

async function postJson(url, payload, headers) {
  const response = await fetch(url, {
    method: "POST",
    headers,
    body: JSON.stringify(payload),
    cache: "no-store",
  });

  return parseJsonResponse(response, url);
}

async function getJson(url, headers) {
  const response = await fetch(url, {
    method: "GET",
    headers,
    cache: "no-store",
  });

  return parseJsonResponse(response, url);
}

function raiseForApiError(response, context) {
  if (response.success !== false) {
    return;
  }

  const errorPayload = response.error;
  const message =
    typeof errorPayload === "object" && errorPayload !== null
      ? errorPayload.message || errorPayload.details
      : errorPayload;

  throw new Error(`${context} failed: ${message || "unknown error"}`);
}

function toFiniteNumber(value, fallback = null) {
  const number = Number(value);

  return Number.isFinite(number) ? number : fallback;
}

function normalizeListStatus({
  listId,
  item = null,
  pageNumber = null,
  totalCount = null,
}) {
  const found = Boolean(item);
  const search = item?.search || {};
  const visibleLeadCount = toFiniteNumber(item?.count, 0);
  const currentResults = toFiniteNumber(search.currentResults, null);
  const totalResults = toFiniteNumber(search.totalResults, null);
  const listStatus = item?.status ?? null;
  const searchStatus = search.searchStatus ?? null;
  const failedMessage = search.failedMessage || null;
  const progressCount = Math.max(
    visibleLeadCount,
    currentResults === null ? 0 : currentResults,
  );
  const expectedResults =
    totalResults === null ? progressCount : Math.max(totalResults, progressCount);
  const remainingResults = Math.max(0, expectedResults - progressCount);
  const hasProgressSignal =
    progressCount > 0 || currentResults !== null || totalResults !== null;
  const heyreachReportsComplete = searchStatus === 2 && !failedMessage;
  const isRunning =
    !found ||
    !hasProgressSignal ||
    (!heyreachReportsComplete &&
      expectedResults > 0 &&
      remainingResults > LIST_STATUS_COMPLETION_TOLERANCE);

  return {
    listId: String(listId),
    found,
    pageNumber,
    totalCount,
    name: item?.name || null,
    count: visibleLeadCount,
    currentResults,
    totalResults,
    expectedResults,
    remainingResults,
    hasProgressSignal,
    listStatus,
    searchStatus,
    failedMessage,
    heyreachReportsComplete,
    isRunning,
    status: !found ? "not_visible_yet" : isRunning ? "running" : "completed",
    finalizedBecause: found && !isRunning ? "heyreach_search_status_completed" : null,
    creationTime: item?.creationTime || null,
  };
}

// One login is shared by everything in this process. The web app loads this file
// once per route, so the state lives on globalThis instead of in the module.
const LOGIN_TIMEOUT_MS = 30_000;
const TOKEN_EXPIRY_MARGIN_MS = 5 * 60_000;
const DEFAULT_TOKEN_LIFETIME_MS = 15 * 60_000;
const loginState = (globalThis.__heyreachLogin ??= {
  credentials: null,
  token: null,
  expiresAt: 0,
  refusal: null,
  pending: null,
});

function tokenExpiry(accessToken, expiresInSeconds) {
  try {
    const { exp } = JSON.parse(Buffer.from(accessToken.split(".")[1], "base64url").toString());

    if (Number.isFinite(exp)) {
      return exp * 1000;
    }
  } catch {
    // Not a readable token; use the lifetime below.
  }

  const seconds = Number(expiresInSeconds);
  return Date.now() + (seconds > 0 ? seconds * 1000 : DEFAULT_TOKEN_LIFETIME_MS);
}

async function logIn(email, password) {
  const response = await fetch(AUTH_URL, {
    method: "POST",
    headers: {
      Accept: "application/json",
      "Content-Type": "application/json-patch+json",
      Referer: "https://app.heyreach.io/",
      "User-Agent": "Mozilla/5.0",
      "X-Requested-With": "XMLHttpRequest",
    },
    body: JSON.stringify({
      userNameOrEmailAddress: email,
      password,
      rememberClient: false,
      gaid: "GA1.1.720463839.1777924551",
    }),
    cache: "no-store",
    signal: AbortSignal.timeout(LOGIN_TIMEOUT_MS),
  });
  const text = await response.text();
  let payload = null;

  try {
    payload = JSON.parse(text);
  } catch {
    // An error page from a proxy, not an answer from HeyReach's login.
  }

  const accessToken = payload?.result?.accessToken;

  if (response.ok && accessToken) {
    return {
      token: accessToken,
      expiresAt: tokenExpiry(accessToken, payload.result.expireInSeconds),
    };
  }

  const reason = [payload?.error?.message, payload?.error?.details].filter(Boolean).join(" ");
  const error = new Error(
    `HeyReach login failed: ${reason || `HTTP ${response.status} without an access token`}`,
  );
  // HeyReach answers a wrong password or a locked account with HTTP 500 and a
  // reason. Busy or broken servers are not a refusal and may be tried again.
  error.refused =
    [400, 401, 403].includes(response.status) ||
    (Boolean(reason) && response.status !== 429 && !/internal error/i.test(reason));
  throw error;
}

/**
 * Returns a HeyReach access token, logging in only when there is no usable one.
 *
 * HeyReach locks an account after a few wrong passwords, so a refused login is
 * never repeated until the credentials change or the process is restarted.
 */
export async function ensureAccessToken() {
  const email = requireEnv("HEYREACH_EMAIL");
  const password = requireEnv("HEYREACH_PASSWORD");
  const credentials = JSON.stringify([email, password]);

  if (loginState.credentials !== credentials) {
    Object.assign(loginState, {
      credentials,
      token: null,
      expiresAt: 0,
      refusal: null,
      pending: null,
    });
  }

  if (loginState.refusal) {
    throw new Error(loginState.refusal);
  }

  if (loginState.token && Date.now() < loginState.expiresAt - TOKEN_EXPIRY_MARGIN_MS) {
    return loginState.token;
  }

  if (!loginState.pending) {
    const pending = logIn(email, password)
      .then(({ token, expiresAt }) => {
        if (loginState.pending === pending) {
          Object.assign(loginState, { token, expiresAt });
        }
        return token;
      })
      .catch((error) => {
        if (error.refused) {
          error.message +=
            " The app will not try again, so the account does not get locked. Check HEYREACH_EMAIL and HEYREACH_PASSWORD, then restart the app and the worker.";

          if (loginState.pending === pending) {
            loginState.refusal = error.message;
          }
        }
        throw error;
      })
      .finally(() => {
        if (loginState.pending === pending) {
          loginState.pending = null;
        }
      });
    loginState.pending = pending;
  }

  return loginState.pending;
}

/** Runs a request, and once more with a new login when HeyReach ended the old one early. */
async function withAccessToken(token, request) {
  const accessToken = token || (await ensureAccessToken());

  try {
    return await request(accessToken);
  } catch (error) {
    if (error?.status !== 401) {
      throw error;
    }

    if (loginState.token === accessToken) {
      loginState.token = null;
    }

    return request(await ensureAccessToken());
  }
}

export async function createScrape({
  token,
  linkedinAccountId,
  searchUrl,
  productName,
  orgUnitId,
  listName = null,
  onCurl = null,
}) {
  const payload = {
    linkedInAccountIds: [linkedinAccountId],
    searchUrl,
    listName: listName || `Automated Scraping - ${productName}`,
    checkOpenProfile: false,
  };
  const buildHeaders = (accessToken) => ({
    Accept: "application/json",
    Authorization: `Bearer ${accessToken}`,
    "Content-Type": "application/json-patch+json",
    Referer: "https://app.heyreach.io/",
    "User-Agent": "Mozilla/5.0",
    "X-Organization-Units": orgUnitId,
    "X-Requested-With": "XMLHttpRequest",
  });

  if (typeof onCurl === "function") {
    // This ends up in the job log, which must not contain a working login.
    const headers = buildHeaders("[hidden]");
    await onCurl({
      url: SCRAPE_URL,
      method: "POST",
      headers,
      payload,
      command: buildCurlCommand(SCRAPE_URL, {
        method: "POST",
        headers,
        payload,
      }),
    });
  }

  const response = await withAccessToken(token, (accessToken) =>
    postJson(SCRAPE_URL, payload, buildHeaders(accessToken)),
  );

  raiseForApiError(response, "Scrape creation");
  return response;
}

export async function fetchAllAccounts({
  token,
  orgUnitId = DEFAULT_ORG_UNIT_ID,
} = {}) {
  const response = await withAccessToken(token, (accessToken) =>
    getJson(ACCOUNTS_URL, {
      Accept: "application/json",
      Authorization: `Bearer ${accessToken}`,
      "Cache-Control": "no-cache",
      Pragma: "no-cache",
      Referer: "https://app.heyreach.io/",
      "User-Agent":
        "Mozilla/5.0 (Linux; Android 6.0; Nexus 5 Build/MRA58N) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/148.0.0.0 Mobile Safari/537.36",
      "X-Organization-Units": orgUnitId,
      "X-Requested-With": "XMLHttpRequest",
      "sec-ch-ua": '"Not/A)Brand";v="99", "Chromium";v="148"',
      "sec-ch-ua-mobile": "?1",
      "sec-ch-ua-platform": '"Android"',
    }),
  );

  raiseForApiError(response, "LinkedIn account lookup");

  if (!Array.isArray(response?.result)) {
    throw new Error("LinkedIn account lookup did not return a result list");
  }

  return response.result;
}

export function filterValidSalesNavAccounts(accounts) {
  return accounts.filter(
    (account) =>
      account?.hasNavigator === true &&
      account?.connectionRequestCooldown === false &&
      account?.hasProxyIssue === false &&
      account?.isValidNavigator === true,
  );
}

function sanitizeAccount(account) {
  const profile = account?.linkedInUserProfile || {};
  const first = String(account?.firstName || "").trim();
  const last = String(account?.lastName || "").trim();
  const profileFirst = String(profile?.firstName || "").trim();
  const profileLast = String(profile?.lastName || "").trim();
  const fullName =
    [first, last].filter(Boolean).join(" ").trim() ||
    [profileFirst, profileLast].filter(Boolean).join(" ").trim() ||
    String(account?.fullName || "").trim() ||
    String(profile?.fullName || "").trim() ||
    "Unnamed Sender";
  const avatarUrl =
    account?.profileImageUrl ||
    profile?.imageUrl ||
    account?.profilePictureUrl ||
    account?.avatarUrl ||
    account?.imageUrl ||
    account?.photoUrl ||
    null;

  return {
    id: account?.id,
    linkedInUserId: profile?.id || null,
    linkedInProfileId: profile?.profileId || null,
    queueTargetId: profile?.id || profile?.profileId || account?.id || null,
    username: profile?.username || account?.username || "",
    emailAddress: account?.emailAddress || "",
    firstName: account?.firstName || profile?.firstName || "",
    lastName: account?.lastName || profile?.lastName || "",
    fullName,
    avatarUrl,
    profileUrl: profile?.profileUrl || account?.profileUrl || "",
    isActive: account?.isActive ?? null,
    activeCampaigns: account?.activeCampaigns ?? null,
    authIsValid: account?.authIsValid ?? null,
    hasNavigator: account?.hasNavigator ?? null,
    connectionRequestCooldown: account?.connectionRequestCooldown ?? null,
    hasProxyIssue: account?.hasProxyIssue ?? null,
    isValidNavigator: account?.isValidNavigator ?? null,
    isValidRecruiter: account?.isValidRecruiter ?? null,
    label: `${fullName} · ${account?.emailAddress || "No email"}`,
  };
}

export async function loadValidAccounts({ token, orgUnitId = DEFAULT_ORG_UNIT_ID } = {}) {
  const accessToken = token || (await ensureAccessToken());
  const allAccounts = await fetchAllAccounts({ token: accessToken, orgUnitId });
  const validAccounts = filterValidSalesNavAccounts(allAccounts);
  const items = validAccounts
    .map((account) => sanitizeAccount(account))
    .sort((left, right) =>
      `${left.fullName}`.localeCompare(`${right.fullName}`) ||
      `${left.id}`.localeCompare(`${right.id}`),
    );

  return {
    fetchedAt: new Date().toISOString(),
    totalCount: allAccounts.length,
    validCount: items.length,
    items,
  };
}

export function chooseAccount(accounts, senderChoice) {
  if (!Array.isArray(accounts) || !accounts.length) {
    throw new Error("No valid Sales Navigator senders are available");
  }

  if (senderChoice === "random") {
    return accounts[Math.floor(Math.random() * accounts.length)];
  }

  const match = accounts.find((account) => String(account.id) === String(senderChoice));

  if (!match) {
    throw new Error("Selected LinkedIn sender was not found or is not valid");
  }

  return match;
}

export async function fetchPaginatedLinkedInUserLists({
  token,
  orgUnitId = DEFAULT_ORG_UNIT_ID,
  pageNumber = 0,
  searchTerm = "",
}) {
  const params = new URLSearchParams({
    pageNumber: String(pageNumber),
    searchTerm,
  });
  const response = await withAccessToken(token, (accessToken) =>
    getJson(`${LISTS_URL}?${params.toString()}`, {
      Accept: "application/json",
      Authorization: `Bearer ${accessToken}`,
      "Cache-Control": "no-cache",
      Expires: "Sat, 01 Jan 2000 00:00:00 GMT",
      Origin: "https://app.heyreach.io",
      Pragma: "no-cache",
      Referer: "https://app.heyreach.io/",
      "User-Agent": "Mozilla/5.0",
      "X-Organization-Units": orgUnitId,
      "X-Requested-With": "XMLHttpRequest",
    }),
  );

  raiseForApiError(response, "LinkedIn user list lookup");
  return response;
}

export async function fetchLinkedInUserListStatus({
  token,
  orgUnitId = DEFAULT_ORG_UNIT_ID,
  listId,
  maxPages = DEFAULT_LIST_STATUS_MAX_PAGES,
  searchTerm = "",
}) {
  const accessToken = token || (await ensureAccessToken());
  const wantedListId = String(listId);
  let latestTotalCount = null;

  for (let pageNumber = 0; pageNumber < maxPages; pageNumber += 1) {
    const response = await fetchPaginatedLinkedInUserLists({
      token: accessToken,
      orgUnitId,
      pageNumber,
      searchTerm,
    });
    const items = Array.isArray(response?.result?.items) ? response.result.items : [];
    latestTotalCount = toFiniteNumber(response?.result?.totalCount, latestTotalCount);
    const item = items.find((entry) => String(entry?.id) === wantedListId);

    if (item) {
      return normalizeListStatus({
        listId: wantedListId,
        item,
        pageNumber,
        totalCount: latestTotalCount,
      });
    }

    if (!items.length) {
      break;
    }
  }

  return normalizeListStatus({
    listId: wantedListId,
    totalCount: latestTotalCount,
  });
}

export function extractListId(response) {
  return (
    response?.result?.linkedInUserList?.id ||
    response?.linkedInUserList?.id ||
    response?.result?.id ||
    response?.id ||
    ""
  ).toString();
}

export async function fetchList({
  listId,
  offset = 0,
  limit = 1000,
  keyword = "",
  leadProfileUrl = "",
  leadLinkedInId = "",
  createdFrom = "",
  createdTo = "",
}) {
  const payload = {
    listId: String(listId),
    offset,
    limit: Math.min(limit, 1000),
  };

  if (keyword) {
    payload.keyword = keyword;
  }

  if (leadProfileUrl) {
    payload.leadProfileUrl = leadProfileUrl;
  }

  if (leadLinkedInId) {
    payload.leadLinkedInId = leadLinkedInId;
  }

  if (createdFrom) {
    payload.createdFrom = createdFrom;
  }

  if (createdTo) {
    payload.createdTo = createdTo;
  }

  return postJson(
    PUBLIC_LIST_URL,
    payload,
    {
      Accept: "application/json",
      "Content-Type": "application/json",
      "User-Agent": "Mozilla/5.0",
      "X-API-KEY": requireEnv("HEYREACH_API_KEY"),
    },
  );
}

export async function fetchAllLeads({ listId, keyword = "", limit = 1000 }) {
  const items = [];
  let offset = 0;

  while (true) {
    const page = await fetchList({
      listId,
      offset,
      keyword,
      limit,
    });
    const currentItems = Array.isArray(page.items) ? page.items : [];
    items.push(...currentItems);

    const totalCount = Number(page.totalCount || items.length);
    offset += currentItems.length;

    if (!currentItems.length || offset >= totalCount) {
      return {
        listId: String(listId),
        totalCount,
        items,
        pagesFetched: totalCount ? Math.max(1, Math.ceil(items.length / limit)) : 1,
      };
    }
  }
}

function wait(milliseconds) {
  return new Promise((resolve) => {
    setTimeout(resolve, milliseconds);
  });
}

export async function waitForListToSettle({
  listId,
  token,
  orgUnitId = DEFAULT_ORG_UNIT_ID,
  pollIntervalMs = DEFAULT_LIST_STATUS_POLL_INTERVAL_MS,
  onUpdate,
}) {
  const observations = [];
  const startedAt = Date.now();
  const accessToken = token || (await ensureAccessToken());

  while (true) {
    const observation = await fetchLinkedInUserListStatus({
      token: accessToken,
      orgUnitId,
      listId,
    });
    const now = Date.now();
    observation.elapsedSeconds = Number(((now - startedAt) / 1000).toFixed(1));
    observation.pollCount = observations.length + 1;

    observations.push(observation);

    if (typeof onUpdate === "function") {
      onUpdate({
        listId: String(listId),
        observation,
        observations: observations.slice(),
        response: observation,
      });
    }

    if (!observation.isRunning) {
      return {
        listId: String(listId),
        finalizedBecause: observation.finalizedBecause,
        observations,
        response: observation,
      };
    }

    await wait(pollIntervalMs);
  }
}
