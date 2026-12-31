import {
  ENRICHMENT_COLUMNS,
  getAllProductLeadTables,
  getLeadTablesForProductColor,
} from "./data.js";
import {
  LEADS_TABLE_FOLLOWERS,
  LEADS_TABLE_FOLLOWERS_DO_NOT_FUNNEL,
  getFollowerLeadTable,
} from "./follower-data.js";
import { optionalEnv } from "./env.js";
import { supabaseGet } from "./supabase-rest.js";

const DEFAULT_LEAD_REUSE_DAYS = 90;
const DAY_MS = 24 * 60 * 60 * 1000;

/** How long a saved profile counts as current. 0 turns reuse off. */
export function leadReuseDays() {
  const days = Number(optionalEnv("LEAD_REUSE_DAYS", String(DEFAULT_LEAD_REUSE_DAYS)));
  return Number.isFinite(days) && days >= 0 ? days : DEFAULT_LEAD_REUSE_DAYS;
}

function inList(values) {
  const quoted = values.map(
    (value) => `"${String(value).replaceAll("\\", "\\\\").replaceAll('"', '\\"')}"`,
  );
  return `in.(${quoted.join(",")})`;
}

async function getRowsIfTableExists(table, params) {
  try {
    const rows = await supabaseGet(table, new URLSearchParams(params).toString());
    return Array.isArray(rows) ? rows : [];
  } catch (error) {
    // The yellow, do-not-funnel and follower tables are optional migrations.
    if (error instanceof Error && error.message.includes("failed with HTTP 404")) {
      return [];
    }
    throw error;
  }
}

/**
 * Looks up people who were enriched successfully within the reuse window.
 *
 * Returns a Map from LinkedIn username to either
 *   { action: "skip" }            this product already has the lead, or
 *   { action: "reuse", columns }  another product or follower job paid for the
 *                                 profile, so its data can be copied.
 *
 * With onlyNewLeads, everyone the product already has is skipped, however old or
 * incomplete the saved lead is. `profileUrls` then covers links without a username;
 * those people are keyed by their link.
 *
 * Follower jobs pass `company` instead of a product: a lead belongs to the followed
 * company. Without `allowReuse` only the people to skip are looked up.
 */
export async function findKnownLeads({
  usernames,
  productId,
  productColor,
  company = null,
  doNotFunnel,
  allowSkip = true,
  allowReuse = true,
  onlyNewLeads = false,
  profileUrls = [],
}) {
  const wanted = [...new Set(usernames.filter(Boolean))];
  const known = new Map();
  const days = leadReuseDays();

  const ownTables = new Set(
    company
      ? [getFollowerLeadTable({ doNotFunnel })]
      : Object.values(getLeadTablesForProductColor(productColor, { doNotFunnel })),
  );
  const [ownColumn, ownValue] = !company
    ? ["product_id", productId]
    : company.urn
      ? ["company_urn", company.urn]
      : ["company", company.name];

  if (onlyNewLeads) {
    const lookups = [
      ["linkedin_username", wanted],
      ["linkedin_url", [...new Set(profileUrls.filter(Boolean))]],
    ].filter(([, values]) => values.length);

    for (const table of ownTables) {
      for (const [column, values] of lookups) {
        const params = { select: column, [ownColumn]: `eq.${ownValue}`, [column]: inList(values) };
        const rows = await supabaseGet(table, new URLSearchParams(params).toString());
        rows.forEach((row) => known.set(row[column], { action: "skip" }));
      }
    }
  }

  if (!wanted.length || days === 0 || !allowReuse) {
    return known;
  }

  const followerTables = [LEADS_TABLE_FOLLOWERS, LEADS_TABLE_FOLLOWERS_DO_NOT_FUNNEL];
  const filters = {
    linkedin_username: inList(wanted),
    linkedin_enrichment_status: "eq.success",
    linkedin_enriched_at: `gte.${new Date(Date.now() - days * DAY_MS).toISOString()}`,
    order: "linkedin_enriched_at.desc",
  };
  const matches = (
    await Promise.all(
      [...getAllProductLeadTables(), ...followerTables].map(async (table) => {
        const ownerColumns = followerTables.includes(table) ? "company,company_urn" : "product_id";
        const rows = await getRowsIfTableExists(table, {
          select: `id,linkedin_username,linkedin_enriched_at,${ownerColumns}`,
          ...filters,
        });
        return rows.map((row) => ({ ...row, table }));
      }),
    )
  ).flat();
  const newest = new Map();

  for (const match of matches) {
    const username = match.linkedin_username;

    if (
      allowSkip &&
      ownTables.has(match.table) &&
      String(match[ownColumn]) === String(ownValue)
    ) {
      known.set(username, { action: "skip" });
      continue;
    }

    const current = newest.get(username);
    if (
      !current ||
      Date.parse(match.linkedin_enriched_at) > Date.parse(current.linkedin_enriched_at)
    ) {
      newest.set(username, match);
    }
  }

  const idsByTable = new Map();
  for (const [username, match] of newest) {
    if (!known.has(username)) {
      idsByTable.set(match.table, [...(idsByTable.get(match.table) || []), match.id]);
    }
  }

  await Promise.all(
    [...idsByTable].map(async ([table, ids]) => {
      const rows = await getRowsIfTableExists(table, {
        select: ENRICHMENT_COLUMNS.join(","),
        id: `in.(${ids.join(",")})`,
      });
      rows.forEach((row) => {
        known.set(row.linkedin_username, {
          action: "reuse",
          // Bulk inserts need the same keys on every row.
          columns: Object.fromEntries(
            ENRICHMENT_COLUMNS.map((column) => [column, row[column] ?? null]),
          ),
        });
      });
    }),
  );

  return known;
}
