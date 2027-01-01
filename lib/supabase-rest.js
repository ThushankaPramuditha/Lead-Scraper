import { requireEnv } from "./env.js";

// Jobs wait for each other's saves, so one stuck request must not block them all.
const REQUEST_TIMEOUT_MS = 2 * 60_000;
const NULL_BYTE_PATTERN = /\u0000/g;

function supabaseHeaders(extra = {}) {
  const serviceKey = requireEnv("SUPABASE_SERVICE_ROLE_SECRET");

  return {
    apikey: serviceKey,
    Authorization: `Bearer ${serviceKey}`,
    ...extra,
  };
}

async function parseJsonResponse(response, label) {
  const text = await response.text();

  if (!response.ok) {
    throw new Error(`${label} failed with HTTP ${response.status}: ${text}`);
  }

  if (!text) {
    return null;
  }

  try {
    return JSON.parse(text);
  } catch {
    throw new Error(`${label} returned invalid JSON`);
  }
}

function supabaseBaseUrl() {
  return requireEnv("SUPABASE_URL").replace(/\/$/, "");
}

function isPlainObject(value) {
  if (!value || typeof value !== "object") {
    return false;
  }

  const prototype = Object.getPrototypeOf(value);
  return prototype === Object.prototype || prototype === null;
}

function sanitizeSupabasePayload(value) {
  if (typeof value === "string") {
    return value.includes("\u0000")
      ? value.replace(NULL_BYTE_PATTERN, "")
      : value;
  }

  if (Array.isArray(value)) {
    return value.map((entry) => sanitizeSupabasePayload(entry));
  }

  if (isPlainObject(value)) {
    return Object.fromEntries(
      Object.entries(value).map(([key, entry]) => [
        sanitizeSupabasePayload(key),
        sanitizeSupabasePayload(entry),
      ]),
    );
  }

  return value;
}

export async function supabaseGet(table, query) {
  const url = `${supabaseBaseUrl()}/rest/v1/${encodeURIComponent(table)}?${query}`;
  const response = await fetch(url, {
    headers: supabaseHeaders({
      Accept: "application/json",
    }),
    cache: "no-store",
    signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS),
  });

  return parseJsonResponse(response, `Supabase GET ${table}`);
}

function parseContentRangeCount(value) {
  if (!value) {
    return null;
  }

  const count = value.split("/").at(-1);

  if (!count || count === "*") {
    return null;
  }

  const parsed = Number(count);
  return Number.isFinite(parsed) ? parsed : null;
}

export async function supabaseGetWithCount(table, query) {
  const url = `${supabaseBaseUrl()}/rest/v1/${encodeURIComponent(table)}?${query}`;
  const response = await fetch(url, {
    headers: supabaseHeaders({
      Accept: "application/json",
      Prefer: "count=exact",
    }),
    cache: "no-store",
    signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS),
  });

  const rows = await parseJsonResponse(response, `Supabase GET ${table}`);

  return {
    rows,
    totalCount: parseContentRangeCount(response.headers.get("content-range")),
  };
}

export async function supabaseInsertRows(table, rows, options = {}) {
  if (!Array.isArray(rows) || !rows.length) {
    return [];
  }

  const params = new URLSearchParams();

  if (options.onConflict) {
    params.set("on_conflict", options.onConflict);
  }

  const suffix = params.toString() ? `?${params.toString()}` : "";
  const response = await fetch(
    `${supabaseBaseUrl()}/rest/v1/${encodeURIComponent(table)}${suffix}`,
    {
      method: "POST",
      headers: supabaseHeaders({
        Accept: "application/json",
        "Content-Type": "application/json",
        Prefer: options.upsert
          ? "resolution=merge-duplicates,return=representation"
          : "return=representation",
      }),
      body: JSON.stringify(sanitizeSupabasePayload(rows)),
      cache: "no-store",
      signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS),
    },
  );

  return parseJsonResponse(response, `Supabase insert into ${table}`);
}

export async function supabaseDeleteRows(table, query) {
  // PostgREST deletes every row when there is no filter.
  if (!query) {
    throw new Error(`Refusing to delete from ${table} without a filter`);
  }

  const url = `${supabaseBaseUrl()}/rest/v1/${encodeURIComponent(table)}?${query}`;
  const response = await fetch(url, {
    method: "DELETE",
    headers: supabaseHeaders({ Accept: "application/json" }),
    cache: "no-store",
    signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS),
  });

  return parseJsonResponse(response, `Supabase delete from ${table}`);
}

export async function supabasePatchRows(table, query, patch) {
  const url = `${supabaseBaseUrl()}/rest/v1/${encodeURIComponent(table)}?${query}`;
  const response = await fetch(url, {
    method: "PATCH",
    headers: supabaseHeaders({
      Accept: "application/json",
      "Content-Type": "application/json",
      Prefer: "return=representation",
    }),
    body: JSON.stringify(sanitizeSupabasePayload(patch)),
    cache: "no-store",
    signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS),
  });

  return parseJsonResponse(response, `Supabase patch ${table}`);
}
