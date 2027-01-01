import {
  apiUrlForQuery,
  chunkSalesNavigatorSearch,
  requestHeaders,
  salesNavSearchQueryFromUrl,
  splitSalesNavFilters,
  unwrapSalesNavSearchResponse,
} from "./salesnav-chunker.js";
import { PAGE_SIZE } from "./salesnav-limits.js";

export { PAGE_SIZE };
// Sales Navigator shows no more people than this for one search.
export const MAX_RESULTS_PER_SEARCH = 2500;
// Leaves room for a search to grow while it is being read over several days.
const CHUNK_LIMIT = 2400;
const MAX_ATTEMPTS = 3;

/** LinkedIn pushed back. `cooldown` means the account should rest, not just log in again. */
export class SalesNavStopError extends Error {
  constructor(message, { status = null, cooldown = true } = {}) {
    super(message);
    this.name = "SalesNavStopError";
    this.status = status;
    this.cooldown = cooldown;
  }
}

function wait(milliseconds) {
  return new Promise((resolve) => setTimeout(resolve, milliseconds));
}

function asText(value) {
  return String(value ?? "").trim() || null;
}

function monthsOf(tenure) {
  if (!tenure) {
    return null;
  }
  return Number(tenure.numYears || 0) * 12 + Number(tenure.numMonths || 0);
}

/** The people on a page, for both response formats LinkedIn uses. */
export function peopleFromResponse(payload) {
  const search = unwrapSalesNavSearchResponse(payload);

  if (Array.isArray(search.elements)) {
    return search.elements;
  }

  const urns = search["*elements"];
  if (!Array.isArray(urns)) {
    throw new Error("LinkedIn's response has no list of people; its format may have changed");
  }

  const byUrn = new Map((payload.included || []).map((item) => [item.entityUrn, item]));
  return urns.map((urn) => {
    const person = byUrn.get(urn);
    if (!person) {
      throw new Error("LinkedIn's response lists a person without details; its format may have changed");
    }
    return person;
  });
}

/** The current companies a search asks for, by ID and by name. */
export function searchedCompanies(query) {
  const filter = splitSalesNavFilters(query).filters.find((expression) =>
    expression.startsWith("(type:CURRENT_COMPANY,"),
  );
  const ids = new Set();
  const names = new Set();

  for (const [, id, name] of (filter || "").matchAll(
    /\((?:id:([^,()]+),)?text:([^,()]*),selectionType:INCLUDED/g,
  )) {
    const companyId = /(\d+)$/.exec(decodeURIComponent(id || ""))?.[1];
    if (companyId) {
      ids.add(companyId);
    }
    names.add(decodeURIComponent(name).trim().toLowerCase());
  }
  return { ids, names };
}

function companyIdOf(position) {
  return /(\d+)$/.exec(position?.companyUrn || "")?.[1] || null;
}

/** People can have several current jobs; prefer the one the search was for. */
function choosePosition(positions, companies) {
  const current = positions.filter((item) => item && item.current !== false);
  return (
    current.find((item) => companies?.ids.has(companyIdOf(item))) ||
    current.find((item) => companies?.names.has(asText(item.companyName)?.toLowerCase())) ||
    current[0] ||
    positions[0] ||
    {}
  );
}

export function mapPerson(person, companies = null) {
  const profileId = /fs_salesProfile:\(?([^,)]+)/.exec(person.entityUrn || "")?.[1] || null;
  const positions = Array.isArray(person.currentPositions) ? person.currentPositions : [];
  const position = choosePosition(positions, companies);
  const companyId = companyIdOf(position);
  const firstName = asText(person.firstName);
  const lastName = asText(person.lastName);

  return {
    profileId,
    memberId: /member:(\d+)/.exec(person.objectUrn || "")?.[1] || null,
    fullName: asText(person.fullName) || asText([firstName, lastName].filter(Boolean).join(" ")),
    firstName,
    lastName,
    jobTitle: asText(position.title),
    companyName: asText(position.companyName),
    companyUrl: companyId ? `https://www.linkedin.com/company/${companyId}/` : null,
    monthsInRole: monthsOf(position.tenureAtPosition),
    monthsAtCompany: monthsOf(position.tenureAtCompany),
    location: asText(person.geoRegion),
    about: asText(person.summary),
    // null means LinkedIn did not say, which is not the same as "no".
    openProfile: typeof person.openLink === "boolean" ? person.openLink : null,
    premium: typeof person.premium === "boolean" ? person.premium : null,
    connectionDegree: person.degree ?? null,
    profileUrl: profileId ? `https://www.linkedin.com/in/${profileId}` : null,
  };
}

/**
 * A fetch that runs inside the open browser page, so the requests use the profile's own
 * connection and its login cookie stays in the browser.
 */
export function browserFetch(page) {
  return async (url, { headers, timeoutMs }) => {
    // The browser sets these itself and rejects or ignores them from a script.
    const allowed = Object.fromEntries(
      Object.entries(headers).filter(
        ([name]) => !/^(cookie|referer|origin|user-agent|sec-.*|proxy-.*)$/i.test(name),
      ),
    );
    const { status, text } = await page.evaluate(
      async (target, requestHeaders, timeout) => {
        const response = await fetch(target, {
          headers: requestHeaders,
          credentials: "include",
          redirect: "manual",
          cache: "no-store",
          signal: AbortSignal.timeout(timeout),
        });
        // A browser hides the real status of a redirect.
        return {
          status: response.type === "opaqueredirect" ? 302 : response.status,
          text: await response.text(),
        };
      },
      url,
      allowed,
      timeoutMs,
    );
    return { status, ok: status >= 200 && status < 300, text: async () => text };
  };
}

async function fetchPage({ session, searchUrl, query, start, timeoutMs, fetchImpl, beforeRequest }) {
  for (let attempt = 1; ; attempt += 1) {
    await beforeRequest();
    let response;
    let text;

    try {
      response = await fetchImpl(apiUrlForQuery(session, query, start), {
        headers: requestHeaders(session, query, searchUrl),
        signal: AbortSignal.timeout(timeoutMs),
        timeoutMs,
        redirect: "manual",
        cache: "no-store",
      });
      text = await response.text();
    } catch (error) {
      if (attempt >= MAX_ATTEMPTS) {
        throw new Error(`Could not reach LinkedIn: ${error.message}`, { cause: error });
      }
      continue;
    }

    const { status } = response;

    if (status === 401) {
      throw new SalesNavStopError(
        "The LinkedIn session expired. Log in again in the GoLogin profile.",
        { status, cooldown: false },
      );
    }
    // Never retried: pushing on after a refusal is what gets accounts restricted.
    if (status >= 300 && status < 400) {
      throw new SalesNavStopError("LinkedIn redirected the request to another page.", { status });
    }
    if (status === 403 || status === 429 || status === 999) {
      throw new SalesNavStopError(`LinkedIn refused the request (HTTP ${status}).`, { status });
    }
    if (status >= 500 && attempt < MAX_ATTEMPTS) {
      continue;
    }
    if (!response.ok) {
      throw new Error(`LinkedIn returned HTTP ${status}`);
    }

    try {
      return JSON.parse(text);
    } catch {
      throw new SalesNavStopError("LinkedIn sent a web page instead of data, often a security check.", {
        status,
      });
    }
  }
}

/**
 * Returns (query, start) => response. Every request of a run goes through one reader, so
 * the pause applies between all of them: planning, pages and retries.
 */
export function createPageReader({
  session,
  searchUrl,
  delayMs = 10_000,
  timeoutMs = 30_000,
  onRequest = null,
  fetchImpl = fetch,
  waitImpl = wait,
}) {
  let requests = 0;

  return (query, start = 0) =>
    fetchPage({
      session,
      searchUrl,
      query,
      start,
      timeoutMs,
      fetchImpl,
      beforeRequest: async () => {
        if (requests > 0) {
          await waitImpl(delayMs);
        }
        requests += 1;
        await onRequest?.();
      },
    });
}

/** Splits a search into parts that are small enough to read completely. */
export async function planSearch({ readPage, session, searchUrl, maxRequests = 120 }) {
  const manifest = await chunkSalesNavigatorSearch({
    searchUrl,
    session,
    limit: CHUNK_LIMIT,
    maxRequests,
    // The same settings as the HeyReach jobs: only splits that cannot lose people.
    maxDepth: 40,
    maxCandidates: 7,
    useCategoricalHeadcount: false,
    peelComplementSplits: true,
    requireCompleteCoverage: true,
    fetchPage: (query) => readPage(query, 0),
  });

  return {
    total: manifest.rootTotal,
    requests: manifest.requestsMade,
    chunks: manifest.chunks.map(({ url, total }) => ({ url, total, nextStart: 0, done: false })),
  };
}

/**
 * Reads the result pages of one search. onPage runs after each page, before the next
 * request, so the caller can save. Only whole pages are read, so maxLeads is rounded
 * down to a multiple of 25. mayReadPage is asked before each page; false ends the run.
 */
export async function scrapeSalesNavPages({
  readPage,
  searchUrl,
  start = 0,
  maxLeads,
  mayReadPage = () => true,
  onPage,
}) {
  const query = salesNavSearchQueryFromUrl(searchUrl);
  const companies = searchedCompanies(query);
  const pages = Math.floor(maxLeads / PAGE_SIZE);
  let nextStart = start;
  let total = null;

  for (let page = 0; page < pages && nextStart < MAX_RESULTS_PER_SEARCH; page += 1) {
    if (!mayReadPage()) {
      return { total, nextStart, done: false };
    }

    const payload = await readPage(query, nextStart);
    const people = peopleFromResponse(payload);
    const reported = unwrapSalesNavSearchResponse(payload).paging.total;

    if (!Number.isInteger(reported)) {
      throw new Error("LinkedIn's response has no result count; its format may have changed");
    }
    total = reported;

    const available = Math.min(total, MAX_RESULTS_PER_SEARCH);
    if (!people.length && nextStart < available) {
      throw new SalesNavStopError(
        `LinkedIn sent an empty page at result ${nextStart} of ${total}.`,
      );
    }

    nextStart += PAGE_SIZE;
    const done = nextStart >= available;
    await onPage({ people, leads: people.map((person) => mapPerson(person, companies)), total, nextStart, done });

    if (done) {
      return { total, nextStart, done };
    }
  }

  return { total, nextStart, done: nextStart >= MAX_RESULTS_PER_SEARCH };
}
