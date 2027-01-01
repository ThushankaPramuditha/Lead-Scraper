const LINKEDIN_HOSTS = new Set(["www.linkedin.com", "linkedin.com"]);

export const DEFAULT_SALESNAV_CHUNK_LIMIT = 2500;

const DIMENSION_PRIORITY = {
  COMPANY_HEADCOUNT: 0,
  COMPANY_HEADQUARTERS: 1,
  REGION: 2,
  CURRENT_COMPANY: 3,
  PAST_COMPANY: 4,
  INDUSTRY: 5,
  SCHOOL: 6,
  FUNCTION: 7,
  SENIORITY_LEVEL: 8,
  LEAD_HIGHLIGHTS: 9,
};
const COMPLEMENT_DIMENSIONS = new Set(
  Object.keys(DIMENSION_PRIORITY).filter((dimension) => dimension !== "COMPANY_HEADCOUNT"),
);
const HEADCOUNT_ORDER = Object.fromEntries(
  [..."ABCDEFGHI"].map((letter, index) => [letter, index]),
);
const PEEL_DIMENSION_PRIORITY = {
  INDUSTRY: 0,
  COMPANY_HEADQUARTERS: 1,
  REGION: 2,
  CURRENT_COMPANY: 3,
  FUNCTION: 4,
  SENIORITY_LEVEL: 5,
  SCHOOL: 6,
  PAST_COMPANY: 7,
};

export class SalesNavChunkerError extends Error {
  constructor(message, options = {}) {
    super(message, options);
    this.name = "SalesNavChunkerError";
  }
}

function wait(milliseconds) {
  return new Promise((resolve) => setTimeout(resolve, milliseconds));
}

function findMatchingParen(text, opening) {
  if (text[opening] !== "(") {
    throw new SalesNavChunkerError("Expected an opening parenthesis");
  }

  let depth = 0;
  for (let index = opening; index < text.length; index += 1) {
    if (text[index] === "(") {
      depth += 1;
    } else if (text[index] === ")") {
      depth -= 1;
      if (depth === 0) {
        return index;
      }
    }
  }

  throw new SalesNavChunkerError("Unbalanced parentheses in Sales Navigator query");
}

export function splitTopLevel(text) {
  if (!text) {
    return [];
  }

  const parts = [];
  let depth = 0;
  let start = 0;

  for (let index = 0; index < text.length; index += 1) {
    if (text[index] === "(") {
      depth += 1;
    } else if (text[index] === ")") {
      depth -= 1;
    } else if (text[index] === "," && depth === 0) {
      parts.push(text.slice(start, index));
      start = index + 1;
    }
  }

  parts.push(text.slice(start));
  return parts.filter(Boolean);
}

function filterBounds(query) {
  const marker = "filters:List(";
  const markerStart = query.indexOf(marker);

  if (markerStart < 0) {
    throw new SalesNavChunkerError(
      "The search URL has no filters:List(...) expression",
    );
  }

  const opening = markerStart + marker.length - 1;
  return [opening, findMatchingParen(query, opening)];
}

export function splitSalesNavFilters(query) {
  const [opening, closing] = filterBounds(query);
  return {
    prefix: query.slice(0, opening + 1),
    filters: splitTopLevel(query.slice(opening + 1, closing)),
    suffix: query.slice(closing),
  };
}

function filterType(expression) {
  return expression.match(/^\(type:([^,()]+),/)?.[1] || null;
}

function selectionTypes(expression) {
  return new Set(
    [...expression.matchAll(/selectionType:(INCLUDED|EXCLUDED)/g)].map(
      (match) => match[1],
    ),
  );
}

export function addSalesNavFilterValues(query, dimension, values) {
  const { prefix, filters, suffix } = splitSalesNavFilters(query);
  const additions = [...values];

  if (!additions.length) {
    return query;
  }

  const existingIndex = filters.findIndex(
    (expression) => filterType(expression) === dimension,
  );

  if (existingIndex >= 0) {
    const expression = filters[existingIndex];
    const marker = "values:List(";
    const markerStart = expression.indexOf(marker);

    if (markerStart < 0) {
      throw new SalesNavChunkerError(`Malformed ${dimension} filter`);
    }

    const opening = markerStart + marker.length - 1;
    const closing = findMatchingParen(expression, opening);
    const oldValues = expression.slice(opening + 1, closing);
    filters[existingIndex] =
      expression.slice(0, opening + 1) +
      oldValues +
      (oldValues ? "," : "") +
      additions.join(",") +
      expression.slice(closing);
  } else {
    filters.push(`(type:${dimension},values:List(${additions.join(",")}))`);
  }

  return prefix + filters.join(",") + suffix;
}

function queryHasIncludedValue(query, dimension) {
  return splitSalesNavFilters(query).filters.some(
    (expression) =>
      filterType(expression) === dimension &&
      selectionTypes(expression).has("INCLUDED"),
  );
}

function encodeFacetPart(value) {
  return encodeURIComponent(String(value)).replace(/[!'()*]/g, (character) =>
    `%${character.charCodeAt(0).toString(16).toUpperCase()}`,
  );
}

function encodeFacetValue(value, selection) {
  const fields = [];

  if (value.valueId !== null) {
    fields.push(`id:${encodeFacetPart(value.valueId)}`);
  }
  fields.push(`text:${encodeFacetPart(value.label)}`);
  fields.push(`selectionType:${selection}`);
  if (value.parentId !== null) {
    fields.push(`parent:(id:${encodeFacetPart(value.parentId)})`);
  }

  return `(${fields.join(",")})`;
}

function normalizeScalar(value) {
  let decoded = value;
  try {
    decoded = decodeURIComponent(value);
  } catch {
    // A literal "%" means the value was never encoded.
  }
  return encodeFacetPart(decoded);
}

/**
 * LinkedIn's query syntax reserves parentheses, commas and colons, so names and
 * IDs must stay percent-encoded inside it. Some copied links have lost that
 * layer, e.g. "text:Amazon Web Services (AWS)", which LinkedIn answers with
 * HTTP 400. Restore it; values that are already encoded are unchanged.
 */
export function normalizeSalesNavQuery(query) {
  return query
    .replace(
      /([(,]text:)((?:(?!\((?:id|text|type):).)*?)(?=,selectionType:(?:INCLUDED|EXCLUDED))/gs,
      (_match, prefix, value) => prefix + normalizeScalar(value),
    )
    .replace(
      /([(,]id:)([^,()]+)/g,
      (_match, prefix, value) => prefix + normalizeScalar(value),
    )
    .replace(
      /([(,]keywords:)(.*?)(?=,(?:filters|recentSearchParam|spellCorrectionEnabled):|\)$)/gs,
      (_match, prefix, value) => prefix + normalizeScalar(value),
    );
}

export function parseSalesNavDisplayCount(value) {
  if (value === null || value === undefined) {
    return null;
  }

  const match = String(value).trim().toUpperCase().replaceAll(",", "").match(
    /^([0-9]+(?:\.[0-9]+)?)([KM])?\+?$/,
  );

  if (!match) {
    return null;
  }

  return Math.trunc(
    Number(match[1]) * ({ K: 1000, M: 1_000_000 }[match[2]] || 1),
  );
}

export function extractSalesNavFacets(metadata) {
  const facets = {};

  function consume(dimension, values) {
    if (!dimension || !(dimension in DIMENSION_PRIORITY)) {
      return;
    }

    const output = facets[dimension] || [];
    const seen = new Set(output.map((value) => `${value.valueId ?? ""}\0${value.label}`));

    for (const item of values || []) {
      if (item?.selectionType) {
        continue;
      }

      const count = parseSalesNavDisplayCount(item?.displayCount);
      const label = item?.displayValue;
      const valueId = item?.id === null || item?.id === undefined ? null : String(item.id);
      const key = `${valueId ?? ""}\0${String(label || "")}`;

      if (!count || !label || seen.has(key)) {
        continue;
      }

      seen.add(key);
      output.push({
        dimension,
        valueId,
        label: String(label),
        count,
        parentId:
          item?.parent?.id === null || item?.parent?.id === undefined
            ? null
            : String(item.parent.id),
      });
    }

    facets[dimension] = output;
  }

  for (const item of metadata?.filters || []) {
    if (item?.singleFilterMetadata) {
      consume(
        item.singleFilterMetadata.type,
        item.singleFilterMetadata.values || [],
      );
    } else if (item?.aggregatedFilterMetadata) {
      for (const group of item.aggregatedFilterMetadata.values || []) {
        consume(group?.type, group?.values || []);
      }
    }
  }

  return facets;
}

export function unwrapSalesNavSearchResponse(payload) {
  if (payload?.paging && typeof payload === "object") {
    return payload;
  }

  // LinkedIn's `application/vnd.linkedin.normalized+json+2.1` response wraps
  // the search result in `data`; older captures returned paging/metadata at the
  // top level. Support both because the live request headers determine which
  // representation LinkedIn sends.
  if (payload?.data?.paging && typeof payload.data === "object") {
    return payload.data;
  }

  throw new SalesNavChunkerError("LinkedIn returned an unexpected response shape");
}

function geographicFamily(label) {
  const normalized = label.toLocaleLowerCase();
  const families = {
    "north-america": new Set(["north america", "namer", "united states"]),
    emea: new Set(["emea", "europe", "schengen area", "european economic area"]),
    "asia-pacific": new Set(["asia", "apac", "apj", "south asia"]),
    "latin-america": new Set(["latin america", "south america"]),
  };

  return Object.entries(families).find(([, labels]) => labels.has(normalized))?.[0] || null;
}

function combinations(values, size, start = 0, prefix = [], output = []) {
  if (prefix.length === size) {
    output.push(prefix);
    return output;
  }

  for (let index = start; index <= values.length - (size - prefix.length); index += 1) {
    combinations(values, size, index + 1, [...prefix, values[index]], output);
  }

  return output;
}

function compareArrays(left, right) {
  for (let index = 0; index < Math.max(left.length, right.length); index += 1) {
    const comparison = (left[index] ?? 0) - (right[index] ?? 0);
    if (comparison !== 0) {
      return comparison;
    }
  }
  return 0;
}

function isPlannerDeadEnd(error) {
  return (
    error instanceof SalesNavChunkerError &&
    /^(Maximum split depth reached|No complete recursive split was found|No effective recursive split was found|Candidate splits could not finish)/.test(
      error.message,
    )
  );
}

function candidateGroups(node, options) {
  const candidates = [];
  const target = node.total / 2;
  const facets = extractSalesNavFacets(node.metadata);

  for (const [dimension, values] of Object.entries(facets)) {
    if (
      !COMPLEMENT_DIMENSIONS.has(dimension) ||
      queryHasIncludedValue(node.query, dimension)
    ) {
      continue;
    }

    const useful = [...values]
      .sort((left, right) => right.count - left.count)
      .slice(0, options.maxValues);
    const dimensionCandidates = [];

    for (
      let size = 1;
      size <= Math.min(options.maxGroupSize, useful.length);
      size += 1
    ) {
      const sameSize = [];

      for (const group of combinations(useful, size)) {
        if (dimension === "COMPANY_HEADQUARTERS" || dimension === "REGION") {
          const knownFamilies = group.map((value) => geographicFamily(value.label)).filter(Boolean);
          if (knownFamilies.length !== new Set(knownFamilies).size) {
            continue;
          }
        }

        const estimate = Math.min(
          node.total - 1,
          group.reduce((sum, value) => sum + value.count, 0),
        );
        if (estimate <= 0) {
          continue;
        }

        sameSize.push({
          dimension,
          values: group,
          estimate,
          priority: DIMENSION_PRIORITY[dimension],
        });
      }

      sameSize.sort((left, right) =>
        compareArrays(
          [
            Math.ceil(left.estimate / options.limit) +
              Math.ceil(Math.max(1, node.total - left.estimate) / options.limit),
            Math.abs(left.estimate - target),
            left.values.length,
          ],
          [
            Math.ceil(right.estimate / options.limit) +
              Math.ceil(Math.max(1, node.total - right.estimate) / options.limit),
            Math.abs(right.estimate - target),
            right.values.length,
          ],
        ),
      );
      dimensionCandidates.push(...sameSize.slice(0, 2));
    }

    candidates.push(...dimensionCandidates);
  }

  candidates.sort((left, right) =>
    compareArrays(
      [
        Math.ceil(left.estimate / options.limit) +
          Math.ceil(Math.max(1, node.total - left.estimate) / options.limit),
        left.priority,
        Math.abs(left.estimate - target),
        left.values.length,
      ],
      [
        Math.ceil(right.estimate / options.limit) +
          Math.ceil(Math.max(1, node.total - right.estimate) / options.limit),
        right.priority,
        Math.abs(right.estimate - target),
        right.values.length,
      ],
    ),
  );
  return candidates.slice(0, options.maxCandidates);
}

function peelCandidateGroups(node, options) {
  const facets = extractSalesNavFacets(node.metadata);
  const candidates = [];

  for (const [dimension, values] of Object.entries(facets)) {
    if (
      !(dimension in PEEL_DIMENSION_PRIORITY) ||
      queryHasIncludedValue(node.query, dimension)
    ) {
      continue;
    }

    const useful = [...values]
      .sort((left, right) => right.count - left.count)
      .slice(0, options.maxValues);

    for (
      let size = 1;
      size <= Math.min(options.maxGroupSize, useful.length);
      size += 1
    ) {
      for (const group of combinations(useful, size)) {
        if (dimension === "COMPANY_HEADQUARTERS" || dimension === "REGION") {
          const families = group
            .map((value) => geographicFamily(value.label))
            .filter(Boolean);
          if (families.length !== new Set(families).size) {
            continue;
          }
        }

        const estimate = group.reduce((sum, value) => sum + value.count, 0);
        const maximumEstimate =
          size === 1 ? options.limit * 2 : options.limit;
        if (estimate <= 0 || estimate > maximumEstimate) {
          continue;
        }

        candidates.push({
          dimension,
          values: group,
          estimate,
          priority: PEEL_DIMENSION_PRIORITY[dimension],
        });
      }
    }
  }

  candidates.sort((left, right) =>
    compareArrays(
      [
        left.priority,
        Math.abs(options.limit - left.estimate),
        -left.estimate,
        left.values.length,
      ],
      [
        right.priority,
        Math.abs(options.limit - right.estimate),
        -right.estimate,
        right.values.length,
      ],
    ),
  );
  return candidates.slice(0, options.maxCandidates);
}

export function partitionSalesNavFacets(values, requestedGroups) {
  if (!values.length) {
    return [];
  }

  const groups = Math.max(1, Math.min(requestedGroups, values.length));
  const length = values.length;
  const prefix = [0];
  for (const value of values) {
    prefix.push(prefix.at(-1) + value.count);
  }

  const costs = Array.from({ length: length + 1 }, () =>
    Array(groups + 1).fill(Number.POSITIVE_INFINITY),
  );
  const cuts = Array.from({ length: length + 1 }, () => Array(groups + 1).fill(0));
  costs[0][0] = 0;

  for (let end = 1; end <= length; end += 1) {
    for (let groupCount = 1; groupCount <= Math.min(groups, end); groupCount += 1) {
      for (let cut = groupCount - 1; cut < end; cut += 1) {
        const prior = costs[cut][groupCount - 1];
        if (!Number.isFinite(prior)) {
          continue;
        }
        const cost = Math.max(prior, prefix[end] - prefix[cut]);
        if (cost < costs[end][groupCount]) {
          costs[end][groupCount] = cost;
          cuts[end][groupCount] = cut;
        }
      }
    }
  }

  const output = [];
  let end = length;
  let groupCount = groups;
  while (groupCount) {
    const cut = cuts[end][groupCount];
    output.push(values.slice(cut, end));
    end = cut;
    groupCount -= 1;
  }
  return output.reverse();
}

export function salesNavSearchQueryFromUrl(searchUrl) {
  let parsed;
  try {
    parsed = new URL(searchUrl);
  } catch {
    throw new SalesNavChunkerError("Expected a valid LinkedIn Sales Navigator URL");
  }

  if (!LINKEDIN_HOSTS.has(parsed.hostname) || parsed.pathname !== "/sales/search/people") {
    throw new SalesNavChunkerError("Expected a LinkedIn Sales Navigator people-search URL");
  }

  const rawQuery = parsed.searchParams.get("query");
  if (!rawQuery) {
    throw new SalesNavChunkerError("The Sales Navigator URL has no query parameter");
  }
  const query = normalizeSalesNavQuery(rawQuery);
  splitSalesNavFilters(query);
  return query;
}

export function salesNavSearchUrlForQuery(originalUrl, query) {
  const parsed = new URL(originalUrl);
  const encodedQuery = encodeURIComponent(query)
    .replaceAll("%28", "(")
    .replaceAll("%29", ")");
  let output = `${parsed.protocol}//${parsed.host}${parsed.pathname}?query=${encodedQuery}`;

  if (parsed.searchParams.get("sessionId")) {
    output += `&sessionId=${encodeURIComponent(parsed.searchParams.get("sessionId"))}`;
  }
  return `${output}&viewAllFilters=true`;
}

export function requestHeaders(session, query, searchUrl) {
  const blocked = new Set([
    "cookie",
    "host",
    "content-length",
    "accept-encoding",
    "connection",
    "referer",
    ":authority",
    ":method",
    ":path",
    ":scheme",
  ]);
  const headers = Object.fromEntries(
    Object.entries(session.headers || {}).filter(
      ([name]) => !blocked.has(name.toLocaleLowerCase()),
    ),
  );
  headers.cookie = session.cookie;
  headers.referer = salesNavSearchUrlForQuery(searchUrl, query);
  return headers;
}

export function apiUrlForQuery(session, query, start = 0) {
  const url = new URL(session.apiUrl);
  const encodedQuery = encodeURIComponent(query)
    .replaceAll("%28", "(")
    .replaceAll("%29", ")")
    .replaceAll("%3A", ":")
    .replaceAll("%2C", ",")
    .replaceAll("%25", "%");
  const decorationId = encodeURIComponent(session.decorationId).replaceAll("%2E", ".");

  return `${url.protocol}//${url.host}${url.pathname}?q=searchQuery&query=${encodedQuery}&start=${start}&count=25&decorationId=${decorationId}`;
}

class SalesNavClient {
  constructor({ session, searchUrl, options }) {
    this.session = session;
    this.searchUrl = searchUrl;
    this.options = options;
    this.cache = new Map();
    this.requestCount = 0;
    this.lastRequestAt = 0;
  }

  async fetch(query) {
    if (this.cache.has(query)) {
      return this.cache.get(query);
    }
    if (this.requestCount >= this.options.maxRequests) {
      throw new SalesNavChunkerError(
        `Sales Navigator request budget exhausted (${this.options.maxRequests})`,
      );
    }

    if (typeof this.options.fetchPage === "function") {
      // The caller sends the request, with its own pauses and rules for stopping.
      this.requestCount += 1;
      const searchPayload = unwrapSalesNavSearchResponse(await this.options.fetchPage(query));
      this.cache.set(query, searchPayload);
      return searchPayload;
    }

    let lastError = null;
    for (let attempt = 0; attempt < 4; attempt += 1) {
      if (typeof this.options.beforeRequest === "function") {
        await this.options.beforeRequest();
      }
      const remainingDelay =
        this.options.delayMs - (Date.now() - this.lastRequestAt);
      if (remainingDelay > 0) {
        await wait(remainingDelay);
      }

      this.requestCount += 1;
      try {
        const response = await fetch(apiUrlForQuery(this.session, query), {
          method: "GET",
          headers: requestHeaders(this.session, query, this.searchUrl),
          signal: AbortSignal.timeout(this.options.timeoutMs),
          cache: "no-store",
        });
        const text = await response.text();

        if (!response.ok) {
          const error = new Error(
            `LinkedIn Sales Navigator returned HTTP ${response.status}: ${text.slice(0, 300)}`,
          );
          error.status = response.status;
          error.retryAfter = response.headers.get("retry-after");
          throw error;
        }

        let payload;
        try {
          payload = JSON.parse(text);
        } catch {
          throw new SalesNavChunkerError("LinkedIn returned invalid JSON");
        }

        const searchPayload = unwrapSalesNavSearchResponse(payload);
        this.cache.set(query, searchPayload);
        return searchPayload;
      } catch (error) {
        lastError = error;
        const status = Number(error?.status);

        if (status === 401 || status === 403) {
          throw new SalesNavChunkerError(
            "LinkedIn rejected the selected GoLogin session. Log in to Sales Navigator in that profile and retry.",
            { cause: error },
          );
        }
        if (
          error instanceof SalesNavChunkerError ||
          (Number.isFinite(status) && ![429, 500, 502, 503, 504].includes(status))
        ) {
          throw error;
        }

        if (attempt < 3) {
          const retryAfter = Number(error?.retryAfter);
          await wait(
            Number.isFinite(retryAfter) && retryAfter >= 0
              ? Math.min(retryAfter * 1000, 30_000)
              : status === 429
                ? Math.min(30_000 * 2 ** attempt, 120_000)
              : Math.min(2 ** attempt * 1000, 15_000),
          );
        }
      } finally {
        this.lastRequestAt = Date.now();
      }
    }

    throw new SalesNavChunkerError(`LinkedIn request failed: ${lastError?.message || lastError}`);
  }

  async node(query, path) {
    const response = await this.fetch(query);
    const total = response?.paging?.total;

    if (!Number.isInteger(total)) {
      throw new SalesNavChunkerError("LinkedIn response has no integer paging.total");
    }

    return { query, total, metadata: response.metadata || {}, path };
  }
}

class Planner {
  constructor(client, options) {
    this.client = client;
    this.options = options;
  }

  planScore(plan) {
    return [
      plan.coverageGap > 0 ? 1 : 0,
      plan.leaves.length,
      plan.coverageGap,
      plan.leaves.reduce((sum, leaf) => sum + leaf.total, 0),
    ];
  }

  async categoricalHeadcountChildren(node) {
    if (queryHasIncludedValue(node.query, "COMPANY_HEADCOUNT")) {
      return null;
    }

    const facets = extractSalesNavFacets(node.metadata).COMPANY_HEADCOUNT || [];
    if (facets.length < 2) {
      return null;
    }

    const values = [...facets].sort(
      (left, right) =>
        (HEADCOUNT_ORDER[left.valueId] ?? Object.keys(HEADCOUNT_ORDER).length) -
          (HEADCOUNT_ORDER[right.valueId] ?? Object.keys(HEADCOUNT_ORDER).length) ||
        left.label.localeCompare(right.label),
    );
    const groupCount = Math.min(
      values.length,
      Math.max(2, Math.ceil(node.total / this.options.limit)),
    );
    const groups = partitionSalesNavFacets(values, groupCount);
    const children = [];

    for (const group of groups) {
      const query = addSalesNavFilterValues(
        node.query,
        "COMPANY_HEADCOUNT",
        group.map((value) => encodeFacetValue(value, "INCLUDED")),
      );
      const labels = group.map((value) => value.label);
      const child = await this.client.node(query, [
        ...node.path,
        { dimension: "COMPANY_HEADCOUNT", values: labels, selection: "INCLUDED" },
      ]);

      if (child.total <= 0 || child.total >= node.total) {
        return null;
      }
      children.push(child);
    }

    const childSum = children.reduce((sum, child) => sum + child.total, 0);
    if (childSum < node.total * 0.9) {
      return null;
    }
    return { groups, children, coverageGap: Math.max(0, node.total - childSum) };
  }

  async probe(node, candidate) {
    const decision = {
      dimension: candidate.dimension,
      values: candidate.values.map((value) => value.label),
    };
    const included = await this.client.node(
      addSalesNavFilterValues(
        node.query,
        candidate.dimension,
        candidate.values.map((value) => encodeFacetValue(value, "INCLUDED")),
      ),
      [...node.path, { ...decision, selection: "INCLUDED" }],
    );
    const excluded = await this.client.node(
      addSalesNavFilterValues(
        node.query,
        candidate.dimension,
        candidate.values.map((value) => encodeFacetValue(value, "EXCLUDED")),
      ),
      [...node.path, { ...decision, selection: "EXCLUDED" }],
    );

    const effective = !(
      Math.min(included.total, excluded.total) <= 0 ||
      Math.max(included.total, excluded.total) >= node.total ||
      included.total + excluded.total < node.total * 0.9
    );

    if (typeof this.options.onProbe === "function") {
      await this.options.onProbe({
        requestCount: this.client.requestCount,
        nodeTotal: node.total,
        depth: node.path.length,
        dimension: candidate.dimension,
        values: candidate.values.map((value) => value.label),
        includedTotal: included.total,
        excludedTotal: excluded.total,
        effective,
      });
    }

    if (!effective) {
      return null;
    }
    return { included, excluded };
  }

  async rankedSplits(node) {
    const splits = [];
    for (const candidate of candidateGroups(node, this.options)) {
      const result = await this.probe(node, candidate);
      if (!result) {
        continue;
      }
      const { included, excluded } = result;
      const score = [
        Math.ceil(included.total / this.options.limit) +
          Math.ceil(excluded.total / this.options.limit),
        Math.max(included.total, excluded.total),
        Math.max(0, included.total + excluded.total - node.total),
        candidate.priority,
        candidate.values.length,
      ];
      splits.push({ score, candidate, included, excluded });
    }
    return splits.sort((left, right) => compareArrays(left.score, right.score));
  }

  async firstCompleteComplementPlan(node, depth) {
    for (const candidate of candidateGroups(node, this.options)) {
      const split = await this.probe(node, candidate);

      if (!split) {
        continue;
      }

      const { included, excluded } = split;
      // INCLUDED and EXCLUDED are exhaustive predicates. Their independently
      // fetched counts can drift by a few rows while planning, but unlike an
      // include-only categorical partition they cannot omit a third group.
      const immediateGap = 0;

      try {
        const includedPlan = await this.plan(included, depth + 1);
        const excludedPlan = await this.plan(excluded, depth + 1);
        const proposed = {
          leaves: [...includedPlan.leaves, ...excludedPlan.leaves],
          coverageGap:
            immediateGap + includedPlan.coverageGap + excludedPlan.coverageGap,
          tree: {
            total: node.total,
            status: "split",
            dimension: candidate.dimension,
            values: candidate.values.map((value) => value.label),
            included: includedPlan.tree,
            excluded: excludedPlan.tree,
          },
        };

        if (!this.options.requireCompleteCoverage || proposed.coverageGap === 0) {
          return proposed;
        }
      } catch (error) {
        if (isPlannerDeadEnd(error)) {
          continue;
        }
        throw error;
      }
    }

    throw new SalesNavChunkerError(
      `No complete recursive split was found for a ${node.total}-result search`,
    );
  }

  async peelCompleteComplementPlan(node, depth) {
    for (const candidate of peelCandidateGroups(node, this.options)) {
      const split = await this.probe(node, candidate);

      if (!split) {
        continue;
      }

      try {
        const includedPlan =
          split.included.total <= this.options.limit
            ? {
                leaves: [split.included],
                coverageGap: 0,
                tree: {
                  total: split.included.total,
                  status: "leaf",
                  path: split.included.path,
                },
              }
            : await this.plan(split.included, depth + 1);
        const remainderPlan = await this.plan(split.excluded, depth + 1);
        return {
          leaves: [...includedPlan.leaves, ...remainderPlan.leaves],
          coverageGap: includedPlan.coverageGap + remainderPlan.coverageGap,
          tree: {
            total: node.total,
            status: "peel-split",
            dimension: candidate.dimension,
            values: candidate.values.map((value) => value.label),
            included: includedPlan.tree,
            excluded: remainderPlan.tree,
          },
        };
      } catch (error) {
        if (isPlannerDeadEnd(error)) {
          continue;
        }
        throw error;
      }
    }

    // If no displayed facet is already small enough to peel, make one
    // verified complementary split and let each child resume peeling.
    return this.firstCompleteComplementPlan(node, depth);
  }

  async plan(node, depth = 0) {
    if (node.total <= this.options.limit) {
      return {
        leaves: [node],
        tree: { total: node.total, status: "leaf", path: node.path },
        coverageGap: 0,
      };
    }
    if (depth >= this.options.maxDepth) {
      throw new SalesNavChunkerError(
        `Maximum split depth reached at a ${node.total}-result search`,
      );
    }

    if (this.options.peelComplementSplits) {
      return this.peelCompleteComplementPlan(node, depth);
    }

    if (this.options.lazyComplementSplits) {
      return this.firstCompleteComplementPlan(node, depth);
    }

    const theoretical = Math.ceil(node.total / this.options.limit);
    let best = null;
    // Headcount values do not cover leads whose current company has no usable
    // size metadata. Follower jobs can disable this shortcut and use only
    // include/exclude splits, which retain the complementary "missing" rows.
    const categorical = this.options.useCategoricalHeadcount
      ? await this.categoricalHeadcountChildren(node)
      : null;

    if (categorical) {
      const childPlans = [];
      try {
        for (const child of categorical.children) {
          childPlans.push(await this.plan(child, depth + 1));
        }
      } catch (error) {
        if (!(error instanceof SalesNavChunkerError)) {
          throw error;
        }
        childPlans.length = 0;
      }

      if (childPlans.length) {
        best = {
          leaves: childPlans.flatMap((plan) => plan.leaves),
          coverageGap:
            categorical.coverageGap +
            childPlans.reduce((sum, plan) => sum + plan.coverageGap, 0),
          tree: {
            total: node.total,
            status: "categorical-split",
            dimension: "COMPANY_HEADCOUNT",
            groups: categorical.groups.map((group, index) => ({
              values: group.map((value) => value.label),
              child: childPlans[index].tree,
            })),
          },
        };
        if (best.leaves.length === theoretical && best.coverageGap === 0) {
          return best;
        }
      }
    }

    const splits = await this.rankedSplits(node);
    if (!splits.length && !best) {
      throw new SalesNavChunkerError(
        `No effective recursive split was found for a ${node.total}-result search`,
      );
    }

    for (const { candidate, included, excluded } of splits.slice(0, this.options.beamWidth)) {
      let includedPlan;
      let excludedPlan;
      try {
        includedPlan = await this.plan(included, depth + 1);
        excludedPlan = await this.plan(excluded, depth + 1);
      } catch (error) {
        if (error instanceof SalesNavChunkerError) {
          continue;
        }
        throw error;
      }

      const proposed = {
        leaves: [...includedPlan.leaves, ...excludedPlan.leaves],
        coverageGap:
          Math.max(0, node.total - included.total - excluded.total) +
          includedPlan.coverageGap +
          excludedPlan.coverageGap,
        tree: {
          total: node.total,
          status: "split",
          dimension: candidate.dimension,
          values: candidate.values.map((value) => value.label),
          included: includedPlan.tree,
          excluded: excludedPlan.tree,
        },
      };

      if (!best || compareArrays(this.planScore(proposed), this.planScore(best)) < 0) {
        best = proposed;
      }
      if (proposed.leaves.length === theoretical && proposed.coverageGap === 0) {
        break;
      }
    }

    if (!best) {
      throw new SalesNavChunkerError(
        `Candidate splits could not finish the ${node.total}-result search`,
      );
    }
    return best;
  }
}

export async function chunkSalesNavigatorSearch({
  searchUrl,
  session,
  limit = DEFAULT_SALESNAV_CHUNK_LIMIT,
  delayMs = 500,
  timeoutMs = 30_000,
  maxRequests = 80,
  maxDepth = 8,
  maxCandidates = 7,
  maxValues = 8,
  maxGroupSize = 3,
  beamWidth = 2,
  useCategoricalHeadcount = true,
  lazyComplementSplits = false,
  peelComplementSplits = false,
  requireCompleteCoverage = false,
  onProbe = null,
  beforeRequest = null,
  fetchPage = null,
} = {}) {
  if (!Number.isInteger(limit) || limit <= 0) {
    throw new SalesNavChunkerError("The Sales Navigator chunk limit must be positive");
  }
  if (!session?.apiUrl || !session?.cookie || !session?.decorationId) {
    throw new SalesNavChunkerError("The GoLogin Sales Navigator session is incomplete");
  }

  const query = salesNavSearchQueryFromUrl(searchUrl);
  const options = {
    limit,
    delayMs: Math.max(0, Number(delayMs) || 0),
    timeoutMs,
    maxRequests,
    maxDepth,
    maxCandidates,
    maxValues,
    maxGroupSize,
    beamWidth,
    useCategoricalHeadcount,
    lazyComplementSplits,
    peelComplementSplits,
    requireCompleteCoverage,
    onProbe,
    beforeRequest,
    fetchPage,
  };
  const client = new SalesNavClient({ session, searchUrl, options });
  const root = await client.node(query, []);
  const plan = await new Planner(client, options).plan(root);

  if (requireCompleteCoverage && plan.coverageGap > 0) {
    throw new SalesNavChunkerError(
      `Sales Navigator chunk plan has a possible coverage gap of ${plan.coverageGap} results`,
    );
  }

  const chunks = plan.leaves.map((leaf, index) => ({
    chunk: index + 1,
    total: leaf.total,
    logic: leaf.path,
    url: salesNavSearchUrlForQuery(searchUrl, leaf.query),
  }));

  return {
    rootTotal: root.total,
    chunkLimit: limit,
    theoreticalMinimum: Math.ceil(root.total / limit),
    actualChunks: chunks.length,
    sumOfChunkCounts: chunks.reduce((sum, chunk) => sum + chunk.total, 0),
    possibleOverlap: chunks.reduce((sum, chunk) => sum + chunk.total, 0) > root.total,
    possibleCoverageGap: plan.coverageGap,
    requestsMade: client.requestCount,
    tree: plan.tree,
    chunks,
  };
}
