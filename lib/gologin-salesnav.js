import { GologinApi } from "gologin";

import { requireEnv } from "./env.js";
import {
  describeGoLoginLaunchFailure,
  describeSearchLoadFailure,
} from "./gologin-errors.js";
import { extractPositionIdsFromExperienceHtml } from "./gologin-position.js";
import {
  SalesNavChunkerError,
  salesNavSearchQueryFromUrl,
} from "./salesnav-chunker.js";

const DEFAULT_TIMEOUT_MS = 4 * 60 * 1000;
// Opening the page and starting the search; slow proxies can need more than a minute.
const SEARCH_START_TIMEOUT_MS = 3 * 60 * 1000;
const SALES_API_PATH = "/sales-api/salesApiLeadSearch";

function withTimeout(promise, timeoutMs, message) {
  let timer = null;
  const timeout = new Promise((_resolve, reject) => {
    timer = setTimeout(() => reject(new Error(message)), timeoutMs);
  });

  return Promise.race([promise, timeout]).finally(() => {
    if (timer) {
      clearTimeout(timer);
    }
  });
}

async function releaseCloudProfile(token, profileId) {
  await fetch(`https://api.gologin.com/browser/${profileId}/web`, {
    method: "DELETE",
    headers: { Authorization: `Bearer ${token}` },
  }).catch(() => {});
}

async function readPageLocation(page) {
  try {
    const title = await withTimeout(page.title(), 5000, "Timed out reading the page title")
      .catch(() => "");
    return { url: page.url(), title };
  } catch {
    return {};
  }
}

function isSalesLeadSearchRequest(request) {
  try {
    const url = new URL(request.url());
    return (
      ["linkedin.com", "www.linkedin.com"].includes(url.hostname) &&
      url.pathname === SALES_API_PATH &&
      url.searchParams.get("q") === "searchQuery"
    );
  } catch {
    return false;
  }
}

function normalizeHeaders(headers) {
  return Object.fromEntries(
    Object.entries(headers || {}).map(([name, value]) => [
      name.toLocaleLowerCase(),
      String(value),
    ]),
  );
}

async function readLinkedInCookies(page) {
  let cookies;

  try {
    // URL-scoped cookies mirror what Chrome sends to the Sales API and avoid
    // duplicate names from unrelated LinkedIn paths.
    cookies = await page.cookies("https://www.linkedin.com/sales/");
  } catch {
    cookies = await page.browserContext().cookies();
  }

  const linkedinCookies = (cookies || []).filter((cookie) =>
    String(cookie?.domain || "")
      .replace(/^\./, "")
      .toLocaleLowerCase()
      .endsWith("linkedin.com"),
  );

  return {
    items: linkedinCookies,
    header: linkedinCookies
      .filter((cookie) => cookie?.name)
      .map((cookie) => `${cookie.name}=${cookie.value || ""}`)
      .join("; "),
  };
}

function sessionFromRequest(request, cookieHeader) {
  const apiUrl = request.url();
  const parsed = new URL(apiUrl);
  const decorationId = parsed.searchParams.get("decorationId");
  const headers = normalizeHeaders(request.headers());

  if (!decorationId) {
    throw new SalesNavChunkerError(
      "LinkedIn's live Sales Navigator request did not include a decorationId",
    );
  }

  if (!headers["csrf-token"]) {
    const csrf = cookieHeader.match(/(?:^|;\s*)JSESSIONID="?([^";]+)"?/i)?.[1];
    if (csrf) {
      headers["csrf-token"] = csrf;
    }
  }
  headers.accept ||= "application/vnd.linkedin.normalized+json+2.1";
  headers["x-restli-protocol-version"] ||= "2.0.0";

  return {
    apiUrl,
    decorationId,
    headers,
    cookie: cookieHeader,
  };
}

/**
 * Launch the selected GoLogin cloud profile and observe its real
 * salesApiLeadSearch request. The request URL/headers plus the profile's current
 * LinkedIn cookies are returned to the chunk planner; credentials are never
 * written to job state or logs.
 */
export async function captureGoLoginSalesNavSession({
  goLoginProfileId,
  searchUrl,
  expectedPrimaryPositionId = null,
  timeoutMs = DEFAULT_TIMEOUT_MS,
  onProgress = null,
  whileOpen = null,
}) {
  salesNavSearchQueryFromUrl(searchUrl);

  if (!String(goLoginProfileId || "").trim()) {
    throw new Error("A GoLogin profile is required to inspect the Sales Navigator search");
  }

  async function report(event, detail = {}) {
    if (typeof onProgress === "function") {
      await onProgress({ event, ...detail });
    }
  }

  const token = requireEnv("GOLOGIN_API_KEY");
  const profileId = String(goLoginProfileId).trim();
  const gl = GologinApi({ token });
  let browser;

  await report("launching_browser", { goLoginProfileId: profileId });

  try {
    ({ browser } = await withTimeout(
      gl.launch({ profileId, cloud: true }),
      timeoutMs,
      "Timed out launching the GoLogin cloud browser for Sales Navigator",
    ));
  } catch (error) {
    const reason = await describeGoLoginLaunchFailure(error, { token, profileId });
    await releaseCloudProfile(token, profileId);
    throw new Error(
      `Could not launch the GoLogin profile for Sales Navigator: ${reason}`,
      // A non-Error cause holds the connection URL, which includes the token.
      error instanceof Error ? { cause: error } : undefined,
    );
  }

  try {
    const page = await browser.newPage();
    // The browser gives up after 30 seconds by itself, which a slow proxy can need.
    page.setDefaultNavigationTimeout(timeoutMs);
    await withTimeout(
      page.goto("https://www.linkedin.com/feed/", { waitUntil: "domcontentloaded" }),
      timeoutMs,
      "Timed out verifying LinkedIn in the GoLogin profile",
    );

    if (/\/login|\/checkpoint|\/authwall|\/uas\//.test(page.url())) {
      throw new Error(
        `The selected GoLogin profile is not logged in to LinkedIn (${page.url()})`,
      );
    }

    await report("session_verified", { url: page.url() });

    if (expectedPrimaryPositionId) {
      const experienceHtml = await page.evaluate(async () => {
        const response = await fetch("/in/me/details/experience/", {
          credentials: "include",
        });
        return response.text();
      });
      const positionIds = extractPositionIdsFromExperienceHtml(experienceHtml);
      const expectedId = String(expectedPrimaryPositionId);

      if (!positionIds.includes(expectedId)) {
        throw new Error(
          `The selected company position (${expectedId}) is no longer on this LinkedIn profile`,
        );
      }
      if (positionIds[0] !== expectedId) {
        throw new Error(
          "The selected company is not this LinkedIn profile's primary current employer, so Sales Navigator would scrape followers of a different company. Change the company again before retrying.",
        );
      }

      await report("primary_position_verified", { positionId: expectedId });
    }

    const observedRequest = withTimeout(
      page.waitForRequest(isSalesLeadSearchRequest, {
        timeout: Math.min(timeoutMs, SEARCH_START_TIMEOUT_MS),
      }),
      Math.min(timeoutMs, SEARCH_START_TIMEOUT_MS),
      "Timed out waiting for the Sales Navigator search request",
    ).catch(async (error) => {
      throw new Error(describeSearchLoadFailure(await readPageLocation(page)), {
        cause: error,
      });
    });
    await report("opening_search", {});
    const [, request] = await Promise.all([
      withTimeout(
        page.goto(searchUrl, { waitUntil: "domcontentloaded" }),
        timeoutMs,
        "Timed out opening the Sales Navigator search in GoLogin",
      ),
      observedRequest,
    ]);
    const cookies = await readLinkedInCookies(page);

    if (!cookies.items.some((cookie) => cookie.name === "li_at") || !cookies.header) {
      throw new Error(
        "The selected GoLogin profile has no authenticated LinkedIn li_at cookie",
      );
    }

    const session = sessionFromRequest(request, cookies.header);
    await report("request_captured", {
      apiPath: new URL(session.apiUrl).pathname,
      cookieCount: cookies.items.length,
    });
    // With whileOpen the browser stays open for it, and its result is returned.
    return whileOpen ? await whileOpen({ session, page }) : session;
  } finally {
    if (browser) {
      await browser.close().catch(() => {});
    }
    await releaseCloudProfile(token, profileId);
  }
}
