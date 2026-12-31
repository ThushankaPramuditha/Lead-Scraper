import {
  buildLinkedInEnrichmentFailure,
  extractLinkedInUsername,
  fetchLinkedInEnrichment,
  mapLinkedInEnrichment,
} from "./linkedin-enrichment.js";
import {
  explainSavedLeadScore,
  formatScoreExplanation,
  isPremiumCountryCode,
  isUnscoredLeadRow,
  scoreEnrichedLeadRow,
  summarizeLeadScores,
} from "./lead-scoring.js";
import {
  matchLeadToSearch,
  parseSearchCriteria,
  SEARCH_MATCH_COLUMNS,
} from "./search-match.js";
import {
  supabaseDeleteRows,
  supabaseGet,
  supabaseInsertRows,
  supabasePatchRows,
} from "./supabase-rest.js";

const PRODUCTS_TABLE = "PeerAnalyst Links";
const ROWS_PAGE_SIZE = 1000;
export const PRODUCT_COLOR_ORANGE = "orange";
export const PRODUCT_COLOR_YELLOW = "yellow";
export const DEFAULT_PRODUCT_COLOR = PRODUCT_COLOR_ORANGE;
export const LEADS_TABLE_ORANGE = "Leads_autoscrape";
export const LEADS_TABLE_YELLOW = "Leads_autoscrape_yellow";
export const LEADS_TABLE_ORANGE_NONPREMIUM = "Leads_autoscrape_nonpremium";
export const LEADS_TABLE_YELLOW_NONPREMIUM = "Leads_autoscrape_yellow_nonpremium";
export const LEADS_TABLE_ORANGE_DO_NOT_FUNNEL = "Leads_autoscrape_donotfunnel";
export const LEADS_TABLE_YELLOW_DO_NOT_FUNNEL = "Leads_autoscrape_donotfunnel_yellow";
export const LEADS_TABLE_ORANGE_NONPREMIUM_DO_NOT_FUNNEL =
  "Leads_autoscrape_donotfunnel_nonpremium";
export const LEADS_TABLE_YELLOW_NONPREMIUM_DO_NOT_FUNNEL =
  "Leads_autoscrape_donotfunnel_yellow_nonpremium";
const LEADS_TABLE_BY_FUNNEL_MODE = {
  funnel: {
    [PRODUCT_COLOR_ORANGE]: {
      premium: LEADS_TABLE_ORANGE,
      nonPremium: LEADS_TABLE_ORANGE_NONPREMIUM,
    },
    [PRODUCT_COLOR_YELLOW]: {
      premium: LEADS_TABLE_YELLOW,
      nonPremium: LEADS_TABLE_YELLOW_NONPREMIUM,
    },
  },
  doNotFunnel: {
    [PRODUCT_COLOR_ORANGE]: {
      premium: LEADS_TABLE_ORANGE_DO_NOT_FUNNEL,
      nonPremium: LEADS_TABLE_ORANGE_NONPREMIUM_DO_NOT_FUNNEL,
    },
    [PRODUCT_COLOR_YELLOW]: {
      premium: LEADS_TABLE_YELLOW_DO_NOT_FUNNEL,
      nonPremium: LEADS_TABLE_YELLOW_NONPREMIUM_DO_NOT_FUNNEL,
    },
  },
};
export const ENRICHMENT_COLUMNS = [
  "linkedin_username",
  "linkedin_enrichment_status",
  "linkedin_enrichment_error",
  "linkedin_enriched_at",
  "linkedin_fullname",
  "linkedin_first_name",
  "linkedin_last_name",
  "linkedin_headline",
  "linkedin_public_identifier",
  "linkedin_profile_url",
  "linkedin_profile_picture_url",
  "linkedin_about",
  "linkedin_location_data",
  "linkedin_creator_hashtags",
  "linkedin_is_creator",
  "linkedin_is_influencer",
  "linkedin_is_premium",
  "linkedin_open_to_work",
  "linkedin_created_timestamp",
  "linkedin_show_follower_count",
  "linkedin_background_picture_url",
  "linkedin_memorialized",
  "linkedin_is_top_voice",
  "linkedin_primary_locale",
  "linkedin_urn",
  "linkedin_follower_count",
  "linkedin_connection_count",
  "linkedin_current_company",
  "linkedin_current_company_urn",
  "linkedin_current_company_url",
  "linkedin_current_company_logo_url",
  "linkedin_top_education_school",
  "linkedin_is_verified",
  "linkedin_top_skills",
  "linkedin_email",
  "linkedin_experience_data",
  "linkedin_education_data",
  "linkedin_featured_data",
  "linkedin_causes_data",
  "linkedin_extra_sections_data",
  "raw_enrichment_data",
];
const LEAD_BASE_COLUMNS = [
  "id",
  "product_id",
  "product_name",
  "peeranalyst_link",
  "first_name",
  "last_name",
  "full_name",
  "linkedin_url",
  "sales_navigator_url",
  "job_title",
  "open_profile",
  "location",
  "company_name",
  "country",
  "connections",
  "premium_account",
  "lead_score",
  "sender_id",
  "batch",
];
const MATCH_EXPORT_LABELS = { match: "yes", mismatch: "check", unknown: "not checked" };
const LEAD_EXPORT_COLUMNS = [...LEAD_BASE_COLUMNS, ...ENRICHMENT_COLUMNS];

export function normalizeProductColor(value) {
  const normalized = String(value || "").trim().toLowerCase();

  return normalized === PRODUCT_COLOR_YELLOW ? PRODUCT_COLOR_YELLOW : PRODUCT_COLOR_ORANGE;
}

export function getLeadTableForProductColor(
  productColor,
  { premium = true, doNotFunnel = false } = {},
) {
  const mode = doNotFunnel ? "doNotFunnel" : "funnel";
  const tables = LEADS_TABLE_BY_FUNNEL_MODE[mode][normalizeProductColor(productColor)];
  return premium ? tables.premium : tables.nonPremium;
}

export function getLeadTablesForProductColor(
  productColor,
  { doNotFunnel = false } = {},
) {
  const mode = doNotFunnel ? "doNotFunnel" : "funnel";
  const tables = LEADS_TABLE_BY_FUNNEL_MODE[mode][normalizeProductColor(productColor)];

  return {
    premium: tables.premium,
    nonPremium: tables.nonPremium,
  };
}

export function getAllProductLeadTables() {
  return Object.values(LEADS_TABLE_BY_FUNNEL_MODE)
    .flatMap((byColor) => Object.values(byColor))
    .flatMap((tables) => Object.values(tables));
}

export function isPremiumLeadRow(row) {
  const location = row?.linkedin_location_data;
  const countryCode =
    location && typeof location === "object" && !Array.isArray(location)
      ? location.country_code
      : null;

  return isPremiumCountryCode(countryCode);
}

export function partitionLeadRowsByGeography(rows) {
  return rows.reduce(
    (partitions, row) => {
      if (isPremiumLeadRow(row)) {
        partitions.premium.push(row);
      } else {
        partitions.nonPremium.push(row);
      }

      return partitions;
    },
    { premium: [], nonPremium: [] },
  );
}

export async function ensureLeadTableSupportsEnrichment(
  productColor = DEFAULT_PRODUCT_COLOR,
  { premium = true, doNotFunnel = false } = {},
) {
  const table = getLeadTableForProductColor(productColor, { premium, doNotFunnel });
  const rows = await supabaseGet(table, "select=*&limit=1");

  if (!Array.isArray(rows) || !rows.length) {
    return;
  }

  const existingColumns = new Set(Object.keys(rows[0]));
  const missingColumns = ENRICHMENT_COLUMNS.filter(
    (column) => !existingColumns.has(column),
  );

  if (missingColumns.length) {
    throw new Error(
      `Supabase table ${table} is missing enrichment columns: ${missingColumns.join(", ")}. Run sql/add_linkedin_enrichment_columns.sql first.`,
    );
  }
}

export async function loadAvailableProducts() {
  const items = [];
  let offset = 0;
  const pageSize = 1000;

  while (true) {
    const rows = await supabaseGet(
      PRODUCTS_TABLE,
      `select=*&order=${encodeURIComponent("Product Name")}.asc&limit=${pageSize}&offset=${offset}`,
    );

    if (!Array.isArray(rows)) {
      throw new Error("Supabase products response was not a list");
    }

    rows.forEach((row) => {
      items.push({
        productId: row["Product ID"],
        productName: row["Product Name"],
        peeranalystLink: row["PeerAnalyst link"],
        logoImageUrl: row.logo_image_url,
        category: row.category,
      });
    });

    if (rows.length < pageSize) {
      break;
    }

    offset += pageSize;
  }

  return {
    fetchedAt: new Date().toISOString(),
    count: items.length,
    items,
  };
}

export async function getProductById(productId) {
  const products = await loadAvailableProducts();
  const match = products.items.find(
    (product) => String(product.productId) === String(productId),
  );

  if (!match) {
    throw new Error("Selected product was not found in Supabase");
  }

  return match;
}

export async function getNextLeadAutoscrapeId(
  productColor = DEFAULT_PRODUCT_COLOR,
  { premium = true, doNotFunnel = false } = {},
) {
  const table = getLeadTableForProductColor(productColor, { premium, doNotFunnel });
  const rows = await supabaseGet(
    table,
    "select=id&order=id.desc&limit=1",
  );

  if (Array.isArray(rows) && rows.length) {
    return Number(rows[0].id) + 1;
  }

  return Math.floor(Date.now() / 1000);
}

// Supabase caps one response (1,000 rows by default), so read page by page.
export async function getAllRows(table, query) {
  const rows = [];

  while (true) {
    const params = new URLSearchParams(query);
    params.set("limit", String(ROWS_PAGE_SIZE));
    params.set("offset", String(rows.length));
    const page = await supabaseGet(table, params.toString());

    if (!Array.isArray(page)) {
      throw new Error("Supabase leads response was not a list");
    }

    rows.push(...page);

    if (page.length < ROWS_PAGE_SIZE) {
      return rows;
    }
  }
}

/** A light view of everything a job has saved, with the table each row is in. */
export async function loadSavedJobLeads(
  jobId,
  { productColor = DEFAULT_PRODUCT_COLOR, doNotFunnel = false } = {},
) {
  const tables = getLeadTablesForProductColor(productColor, { doNotFunnel });
  const query = new URLSearchParams({
    select:
      "id,full_name,job_title,company_name,product_name,linkedin_url,linkedin_username,linkedin_enrichment_status,linkedin_enriched_at,lead_score",
    batch: `eq.${String(jobId)}`,
    order: "id.asc",
  });
  const [premium, nonPremium] = await Promise.all([
    getAllRows(tables.premium, query),
    getAllRows(tables.nonPremium, query),
  ]);

  return [
    ...premium.map((row) => ({ ...row, geography: "premium", table: tables.premium })),
    ...nonPremium.map((row) => ({ ...row, geography: "nonPremium", table: tables.nonPremium })),
  ];
}

/** Identifies a lead within one job, before and after it is saved. */
export function savedLeadKey(row) {
  return row.linkedin_url || [row.full_name, row.job_title, row.company_name].join("|");
}

/**
 * Stores profile data for a lead that was saved without it. A lead without a
 * location is filed as non-premium, so it may have to move to the premium table.
 */
export async function saveRecoveredEnrichment(
  lead,
  columns,
  { productColor = DEFAULT_PRODUCT_COLOR, doNotFunnel = false } = {},
) {
  const byId = `id=eq.${encodeURIComponent(String(lead.id))}`;

  if (lead.geography === "premium" || !isPremiumLeadRow(columns)) {
    await supabasePatchRows(lead.table, byId, columns);
    return;
  }

  const [fullRow] = await supabaseGet(lead.table, `select=*&${byId}`);

  if (!fullRow) {
    throw new Error(`Lead ${lead.id} is no longer in ${lead.table}`);
  }

  // Insert before deleting: an interruption leaves a stale copy, never a lost lead.
  const premiumTable = getLeadTableForProductColor(productColor, { doNotFunnel });
  const id = await getNextLeadAutoscrapeId(productColor, { doNotFunnel });
  await supabaseInsertRows(premiumTable, [{ ...fullRow, ...columns, id }]);
  await deleteSavedLead(lead);
}

export async function deleteSavedLead(lead) {
  await supabaseDeleteRows(lead.table, `id=eq.${encodeURIComponent(String(lead.id))}`);
}

/** Pass searchUrl to also compare each lead with the search; it reads much more data. */
export async function listLeadRowsByBatch(
  batchId,
  { productColor = DEFAULT_PRODUCT_COLOR, doNotFunnel = false, searchUrl = null } = {},
) {
  const tables = getLeadTablesForProductColor(productColor, { doNotFunnel });
  const columns = [
    "id",
    "full_name",
    "job_title",
    "linkedin_url",
    "linkedin_profile_picture_url",
    "linkedin_enrichment_status",
    "lead_score",
  ];
  const criteria = searchUrl ? parseSearchCriteria(searchUrl) : null;
  const query = new URLSearchParams({
    select: [...new Set([...columns, ...(criteria?.checks.length ? SEARCH_MATCH_COLUMNS : [])])].join(","),
    batch: `eq.${String(batchId)}`,
    order: "id.asc",
  });

  const resultSets = await Promise.all(
    Object.entries(tables).map(async ([geography, table]) =>
      (await getAllRows(table, query)).map((row) => ({ ...row, geography })),
    ),
  );

  return resultSets.flat().map((row) => ({
    id: row.id,
    geography: row.geography,
    fullName: row.full_name || "Unknown",
    jobTitle: row.job_title || null,
    linkedinUrl: row.linkedin_url || null,
    imageUrl: row.linkedin_profile_picture_url || null,
    status: row.linkedin_enrichment_status || "success",
    leadScore: isUnscoredLeadRow(row) ? null : Number(row.lead_score) || 0,
    searchMatch: searchUrl ? summarizeMatch(matchLeadToSearch(row, criteria)) : null,
  }));
}

function summarizeMatch({ status, reason }) {
  return { status, reason };
}

/** Why one saved lead got its score, and how it compares with the search. */
export async function getLeadInsight(
  jobId,
  { id, geography, searchUrl, productColor = DEFAULT_PRODUCT_COLOR, doNotFunnel = false },
) {
  const table = getLeadTableForProductColor(productColor, {
    premium: geography === "premium",
    doNotFunnel,
  });
  const query = new URLSearchParams({
    select: [...SEARCH_MATCH_COLUMNS, "product_name", "lead_score", "raw_enrichment_data"].join(","),
    id: `eq.${id}`,
    batch: `eq.${jobId}`,
    limit: "1",
  });
  const [row] = await supabaseGet(table, query.toString());

  if (!row) {
    return null;
  }

  const criteria = parseSearchCriteria(searchUrl);

  return {
    score: explainSavedLeadScore(row),
    unscored: isUnscoredLeadRow(row),
    match: matchLeadToSearch(row, criteria),
    uncheckedFilters: criteria?.unchecked || [],
  };
}

export async function listLeadExportRowsByBatch(
  batchId,
  { productColor = DEFAULT_PRODUCT_COLOR, doNotFunnel = false, searchUrl = null } = {},
) {
  const tables = getLeadTablesForProductColor(productColor, { doNotFunnel });
  const criteria = parseSearchCriteria(searchUrl);
  const query = new URLSearchParams({
    select: LEAD_EXPORT_COLUMNS.join(","),
    batch: `eq.${String(batchId)}`,
    order: "id.asc",
  });

  const resultSets = await Promise.all(
    Object.values(tables).map((table) => getAllRows(table, query)),
  );

  return resultSets
    .flat()
    .sort((left, right) => Number(left.id || 0) - Number(right.id || 0))
    .map((row) => {
      const match = matchLeadToSearch(row, criteria);

      return {
        ...row,
        score_explanation: formatScoreExplanation(explainSavedLeadScore(row)),
        search_match: MATCH_EXPORT_LABELS[match.status],
        search_match_notes: match.reason,
      };
    });
}

function inferCountry(location) {
  if (!location) {
    return null;
  }

  const parts = String(location)
    .split(",")
    .map((part) => part.trim())
    .filter(Boolean);

  return parts.length ? parts[parts.length - 1] : null;
}

function formatLeadName(lead) {
  return [lead.firstName, lead.lastName].filter(Boolean).join(" ").trim() || "Unknown";
}

export function buildLeadBaseRow({ lead, product, searchUrl, id, batch, senderId }) {
  const firstName = String(lead.firstName || "").trim() || null;
  const lastName = String(lead.lastName || "").trim() || null;
  const fullName = [firstName, lastName].filter(Boolean).join(" ").trim() || null;
  const location = lead.location || null;

  return {
    id,
    product_id: String(product.productId),
    product_name: product.productName || null,
    peeranalyst_link: product.peeranalystLink || null,
    first_name: firstName,
    last_name: lastName,
    full_name: fullName,
    linkedin_url: lead.profileUrl || null,
    sales_navigator_url: searchUrl,
    job_title: lead.position || null,
    open_profile: false,
    location,
    company_name: lead.companyName || null,
    country: inferCountry(location),
    connections:
      lead.connections === undefined || lead.connections === null
        ? null
        : String(lead.connections),
    premium_account: null,
    lead_score: 0,
    sender_id: senderId || null,
    batch: batch || null,
  };
}

async function mapLeadsForSupabase({
  leads,
  product,
  searchUrl,
  onEnrichmentProgress,
  onPhaseChange,
}) {
  const progress = {
    succeeded: 0,
    failed: 0,
    skipped: 0,
    completed: 0,
  };
  const total = leads.length;

  if (typeof onPhaseChange === "function") {
    onPhaseChange({
      phase: "enriching-leads",
      message: `Enriching ${total} leads in parallel at up to 100 requests per minute.`,
    });
  }

  const tasks = leads.map(async (lead, index) => {
    const progressIndex = index + 1;
    const leadName = formatLeadName(lead);
    const linkedinUsername = extractLinkedInUsername(lead.profileUrl || "");
    const baseRow = buildLeadBaseRow({
      lead,
      product,
      searchUrl,
      id: index,
    });

    let enrichmentColumns;
    let hasReportedStart = false;

    if (!linkedinUsername) {
      progress.skipped += 1;
      progress.completed += 1;
      enrichmentColumns = buildLinkedInEnrichmentFailure({
        username: null,
        errorMessage: "Could not extract LinkedIn username from the scraped profile URL",
        status: "skipped",
      });
    } else {
      try {
        const payload = await fetchLinkedInEnrichment(linkedinUsername, {
          onAttemptStart({ attempt }) {
            if (attempt !== 1 || hasReportedStart || typeof onEnrichmentProgress !== "function") {
              return;
            }

            hasReportedStart = true;
            onEnrichmentProgress({
              index: progressIndex,
              total,
              completed: progress.completed,
              succeeded: progress.succeeded,
              failed: progress.failed,
              skipped: progress.skipped,
              leadName,
              linkedinUsername,
              status: "running",
            });
          },
        });
        enrichmentColumns = mapLinkedInEnrichment({
          rawPayload: payload,
          username: linkedinUsername,
        });
        progress.succeeded += 1;
      } catch (error) {
        progress.failed += 1;
        enrichmentColumns = buildLinkedInEnrichmentFailure({
          username: linkedinUsername,
          errorMessage:
            error instanceof Error ? error.message : "LinkedIn enrichment failed",
          rawPayload: error?.rawPayload || null,
        });
      }

      progress.completed += 1;
    }

    if (typeof onEnrichmentProgress === "function") {
      onEnrichmentProgress({
        index: progressIndex,
        total,
        completed: progress.completed,
        succeeded: progress.succeeded,
        failed: progress.failed,
        skipped: progress.skipped,
        leadName,
        linkedinUsername,
        status: enrichmentColumns.linkedin_enrichment_status || "success",
        error: enrichmentColumns.linkedin_enrichment_error,
      });
    }

    return {
      index,
      row: {
        ...baseRow,
        ...enrichmentColumns,
      },
    };
  });

  const rows = (await Promise.all(tasks))
    .sort((left, right) => left.index - right.index)
    .map((item) => item.row);

  if (typeof onPhaseChange === "function") {
    onPhaseChange({
      phase: "scoring-and-saving-leads",
      message: "Scoring and writing enriched leads to Supabase.",
    });
  }

  return {
    rows,
    enrichmentSummary: {
      total,
      succeeded: progress.succeeded,
      failed: progress.failed,
      skipped: progress.skipped,
    },
  };
}

export async function saveLeadsToSupabase({
  product,
  leads,
  searchUrl,
  productColor = DEFAULT_PRODUCT_COLOR,
  doNotFunnel = false,
  onEnrichmentProgress,
  onPhaseChange,
}) {
  const tables = getLeadTablesForProductColor(productColor, { doNotFunnel });
  await Promise.all([
    ensureLeadTableSupportsEnrichment(productColor, { doNotFunnel }),
    ensureLeadTableSupportsEnrichment(productColor, { premium: false, doNotFunnel }),
  ]);
  const { rows, enrichmentSummary } = await mapLeadsForSupabase({
    leads,
    product,
    searchUrl,
    onEnrichmentProgress,
    onPhaseChange,
  });
  const scoredRows = rows.map((row) => scoreEnrichedLeadRow(row));
  const leadScoreSummary = summarizeLeadScores(scoredRows);
  const partitions = partitionLeadRowsByGeography(scoredRows);
  const [premiumStartId, nonPremiumStartId] = await Promise.all([
    getNextLeadAutoscrapeId(productColor, { doNotFunnel }),
    getNextLeadAutoscrapeId(productColor, { premium: false, doNotFunnel }),
  ]);
  const premiumRows = partitions.premium.map((row, index) => ({
    ...row,
    id: premiumStartId + index,
  }));
  const nonPremiumRows = partitions.nonPremium.map((row, index) => ({
    ...row,
    id: nonPremiumStartId + index,
  }));
  const [insertedPremium, insertedNonPremium] = await Promise.all([
    supabaseInsertRows(tables.premium, premiumRows),
    supabaseInsertRows(tables.nonPremium, nonPremiumRows),
  ]);
  const insertedCount = insertedPremium.length + insertedNonPremium.length;

  return {
    insertedCount,
    firstInsertedId: insertedPremium.length
      ? premiumStartId
      : insertedNonPremium.length
        ? nonPremiumStartId
        : null,
    table: tables.premium,
    tables,
    premiumInsertedCount: insertedPremium.length,
    nonPremiumInsertedCount: insertedNonPremium.length,
    firstInsertedIds: {
      premium: insertedPremium.length ? premiumStartId : null,
      nonPremium: insertedNonPremium.length ? nonPremiumStartId : null,
    },
    enrichmentSummary,
    leadScoreSummary,
  };
}

export async function upsertLeadRows(
  rows,
  { productColor = DEFAULT_PRODUCT_COLOR, doNotFunnel = false } = {},
) {
  const tables = getLeadTablesForProductColor(productColor, { doNotFunnel });
  const partitions = partitionLeadRowsByGeography(rows);
  const [insertedPremium, insertedNonPremium] = await Promise.all([
    supabaseInsertRows(tables.premium, partitions.premium, {
      upsert: true,
      onConflict: "id",
    }),
    supabaseInsertRows(tables.nonPremium, partitions.nonPremium, {
      upsert: true,
      onConflict: "id",
    }),
  ]);

  return [...insertedPremium, ...insertedNonPremium];
}
