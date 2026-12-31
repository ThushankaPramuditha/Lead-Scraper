import { getAllRows } from "./data.js";
import { supabaseGet, supabaseInsertRows } from "./supabase-rest.js";

export const LEADS_TABLE_FOLLOWERS = "Leads_autoscrape_followers";
export const LEADS_TABLE_FOLLOWERS_DO_NOT_FUNNEL =
  "Leads_autoscrape_donotfunnel_followers";

export function getFollowerLeadTable({ doNotFunnel = false } = {}) {
  return doNotFunnel
    ? LEADS_TABLE_FOLLOWERS_DO_NOT_FUNNEL
    : LEADS_TABLE_FOLLOWERS;
}

// Same enrichment surface as the product tables; only the product columns differ.
const REQUIRED_ENRICHMENT_COLUMNS = [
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

const FOLLOWER_LEAD_BASE_COLUMNS = [
  "id",
  "company",
  "company_urn",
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

const FOLLOWER_LEAD_EXPORT_COLUMNS = [
  ...FOLLOWER_LEAD_BASE_COLUMNS,
  ...REQUIRED_ENRICHMENT_COLUMNS,
];

export async function ensureFollowerLeadTableSupportsEnrichment({
  doNotFunnel = false,
} = {}) {
  const table = getFollowerLeadTable({ doNotFunnel });
  const rows = await supabaseGet(table, "select=*&limit=1");

  if (!Array.isArray(rows) || !rows.length) {
    return;
  }

  const existingColumns = new Set(Object.keys(rows[0]));
  const missingColumns = [
    ...REQUIRED_ENRICHMENT_COLUMNS,
    "company",
    "company_urn",
  ].filter((column) => !existingColumns.has(column));

  if (missingColumns.length) {
    throw new Error(
      `Supabase table ${table} is missing columns: ${missingColumns.join(", ")}. Run the matching table setup SQL first.`,
    );
  }
}

export async function getNextFollowerLeadId({ doNotFunnel = false } = {}) {
  const table = getFollowerLeadTable({ doNotFunnel });
  const rows = await supabaseGet(table, "select=id&order=id.desc&limit=1");

  if (Array.isArray(rows) && rows.length) {
    return Number(rows[0].id) + 1;
  }

  return Math.floor(Date.now() / 1000);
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

export function buildFollowerLeadBaseRow({ lead, company, searchUrl, id, batch, senderId }) {
  const firstName = String(lead.firstName || "").trim() || null;
  const lastName = String(lead.lastName || "").trim() || null;
  const fullName = [firstName, lastName].filter(Boolean).join(" ").trim() || null;
  const location = lead.location || null;

  return {
    id,
    company: company?.companyName || null,
    company_urn: company?.companyUrn || null,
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
    // Follower scrapes have no product to score relevance against, so scoring is skipped.
    lead_score: 0,
    sender_id: senderId || null,
    batch: batch || null,
  };
}

export async function upsertFollowerLeadRows(
  rows,
  { doNotFunnel = false } = {},
) {
  const table = getFollowerLeadTable({ doNotFunnel });

  return supabaseInsertRows(table, rows, {
    upsert: true,
    onConflict: "id",
  });
}

/** A light view of everything a follower job has saved. */
export async function loadSavedFollowerJobLeads(jobId, { doNotFunnel = false } = {}) {
  const query = new URLSearchParams({
    select: "id,full_name,job_title,company_name,linkedin_url,linkedin_enrichment_status",
    batch: `eq.${String(jobId)}`,
    order: "id.asc",
  });
  return getAllRows(getFollowerLeadTable({ doNotFunnel }), query);
}

export async function listFollowerLeadRowsByBatch(
  batchId,
  { doNotFunnel = false } = {},
) {
  const query = new URLSearchParams({
    select:
      "id,full_name,job_title,linkedin_url,linkedin_profile_picture_url,linkedin_enrichment_status,lead_score",
    batch: `eq.${String(batchId)}`,
    order: "id.asc",
  });
  const rows = await getAllRows(getFollowerLeadTable({ doNotFunnel }), query);

  return rows.map((row) => ({
    id: row.id,
    fullName: row.full_name || "Unknown",
    jobTitle: row.job_title || null,
    linkedinUrl: row.linkedin_url || null,
    imageUrl: row.linkedin_profile_picture_url || null,
    status: row.linkedin_enrichment_status || "success",
    leadScore: Number.isFinite(Number(row.lead_score)) ? Number(row.lead_score) : 0,
  }));
}

export async function listFollowerLeadExportRowsByBatch(
  batchId,
  { limit = 100000, doNotFunnel = false } = {},
) {
  const table = getFollowerLeadTable({ doNotFunnel });
  const safeLimit = Math.max(1, Math.min(Number(limit) || 100000, 100000));
  const pageSize = Math.min(1000, safeLimit);
  const rows = [];

  while (rows.length < safeLimit) {
    const currentLimit = Math.min(pageSize, safeLimit - rows.length);
    const query = new URLSearchParams({
      select: FOLLOWER_LEAD_EXPORT_COLUMNS.join(","),
      batch: `eq.${String(batchId)}`,
      order: "id.asc",
      limit: String(currentLimit),
      offset: String(rows.length),
    });
    const page = await supabaseGet(table, query.toString());

    if (!Array.isArray(page)) {
      throw new Error("Supabase follower lead export response was not a list");
    }

    rows.push(...page);
    if (page.length < currentLimit) {
      break;
    }
  }

  return rows;
}
