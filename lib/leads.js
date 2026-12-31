import { requireEnv } from "./env.js";
import { supabaseGetWithCount, supabaseInsertRows } from "./supabase-rest.js";

export const LEADS_PAGE_SIZE = 50;
export const MAX_LEADS_PER_CHANGE = 200;
export const MAX_EXPORT_ROWS = 50_000;
const EXPORT_PAGE_SIZE = 1000;
const SETUP_MESSAGE =
  "The lead screen is not set up in this database. Run supabase/migrations/20270102000000_lead_tracking.sql first.";
const SORT_ORDERS = {
  score: "lead_score.desc.nullslast",
  newest: "scraped_at.desc.nullslast",
  name: "full_name.asc.nullslast",
};
const COLUMNS = [
  "source_table",
  "id",
  "kind",
  "product_name",
  "do_not_funnel",
  "full_name",
  "job_title",
  "company_name",
  "location",
  "linkedin_url",
  "linkedin_profile_picture_url",
  "linkedin_email",
  "linkedin_enrichment_status",
  "lead_score",
  "person_key",
  "scraped_at",
  "owner_email",
  "contacted_at",
  "contacted_by",
];

function mapLead(row) {
  return {
    key: `${row.source_table}:${row.id}`,
    personKey: row.person_key,
    kind: row.kind,
    productName: row.product_name,
    doNotFunnel: row.do_not_funnel,
    fullName: row.full_name || "Unknown",
    jobTitle: row.job_title,
    companyName: row.company_name,
    location: row.location,
    linkedinUrl: row.linkedin_url,
    imageUrl: row.linkedin_profile_picture_url,
    email: row.linkedin_email,
    // Follower leads have no product to score against.
    leadScore:
      row.kind === "product" && row.linkedin_enrichment_status === "success"
        ? row.lead_score
        : null,
    scrapedAt: row.scraped_at,
    ownerEmail: row.owner_email,
    contactedAt: row.contacted_at,
    contactedBy: row.contacted_by,
  };
}

/** Reads the filters of the lead screen from a request address. */
export function readLeadFilters(params) {
  const minScore = params.get("minScore");

  return {
    search: (params.get("search") || "").slice(0, 200),
    owner: params.get("owner") || "",
    contacted: params.get("contacted") || "",
    minScore: minScore ? Number(minScore) : null,
    sort: params.get("sort") || "score",
  };
}

// owner: "", "none" or an email. contacted: "", "yes" or "no".
function buildLeadQuery({
  search = "",
  owner = "",
  contacted = "",
  minScore = null,
  sort = "score",
}) {
  const query = new URLSearchParams({
    select: COLUMNS.join(","),
    order: `${SORT_ORDERS[sort] || SORT_ORDERS.score},source_table.asc,id.asc`,
  });

  // Every word must appear somewhere in the name, title, company, product or location.
  for (const word of search.split(/\s+/).filter(Boolean).slice(0, 10)) {
    query.append("search_text", `ilike.*${word.replace(/[\\%_*]/g, "\\$&").replaceAll("\\*", "")}*`);
  }

  if (owner) {
    query.set("owner_email", owner === "none" ? "is.null" : `eq.${owner}`);
  }

  if (contacted) {
    query.set("contacted_at", contacted === "yes" ? "not.is.null" : "is.null");
  }

  if (Number.isFinite(minScore)) {
    query.set("kind", "eq.product");
    query.set("linkedin_enrichment_status", "eq.success");
    query.set("lead_score", `gte.${minScore}`);
  }

  return query;
}

function readableError(error) {
  return error instanceof Error && error.message.includes("all_leads failed with HTTP 404")
    ? new Error(SETUP_MESSAGE)
    : error;
}

export async function listLeads({ page = 1, ...filters } = {}) {
  const query = buildLeadQuery(filters);
  query.set("limit", String(LEADS_PAGE_SIZE));
  query.set("offset", String((page - 1) * LEADS_PAGE_SIZE));
  let result;

  try {
    const { rows, totalCount } = await supabaseGetWithCount("all_leads", query.toString());
    result = { items: rows.map(mapLead), totalCount: totalCount ?? rows.length, page };
  } catch (error) {
    if (page === 1 || !String(error?.message).includes("HTTP 416")) {
      throw readableError(error);
    }
  }

  if (result?.items.length || page === 1) {
    return result;
  }

  // The list got shorter while somebody was on its last page.
  const first = await listLeads(filters);
  const lastPage = Math.ceil(first.totalCount / LEADS_PAGE_SIZE);
  return lastPage > 1 && lastPage < page ? listLeads({ ...filters, page: lastPage }) : first;
}

const EXPORT_COLUMNS = {
  full_name: (lead) => lead.fullName,
  job_title: (lead) => lead.jobTitle,
  company_name: (lead) => lead.companyName,
  location: (lead) => lead.location,
  email: (lead) => lead.email,
  linkedin_url: (lead) => lead.linkedinUrl,
  source: (lead) => lead.kind,
  product_or_followed_company: (lead) => lead.productName,
  lead_score: (lead) => lead.leadScore,
  do_not_funnel: (lead) => (lead.doNotFunnel ? "yes" : "no"),
  owner: (lead) => lead.ownerEmail,
  contacted: (lead) => (lead.contactedAt ? "yes" : "no"),
  contacted_at: (lead) => lead.contactedAt,
  contacted_by: (lead) => lead.contactedBy,
  scraped_at: (lead) => lead.scrapedAt,
};

function csvCell(value) {
  let text = String(value ?? "");

  // People choose their own names and titles. Excel runs text starting with these
  // characters as a formula, so an apostrophe keeps it as text.
  if (typeof value === "string" && /^[=+\-@\t\r]/.test(text)) {
    text = `'${text}`;
  }

  return /[",\n\r]/.test(text) ? `"${text.replaceAll('"', '""')}"` : text;
}

/** Every lead that matches the filters, on all pages. */
export async function exportLeadsCsv(filters) {
  const query = buildLeadQuery(filters);
  query.set("limit", String(EXPORT_PAGE_SIZE));
  const lines = [Object.keys(EXPORT_COLUMNS).join(",")];
  let count = 0;
  let total = 0;

  try {
    do {
      query.set("offset", String(count));
      const { rows, totalCount } = await supabaseGetWithCount("all_leads", query.toString());
      total = totalCount ?? count + rows.length;

      if (total > MAX_EXPORT_ROWS) {
        throw new Error(
          `${total.toLocaleString("en-US")} leads match. Use the filters to get below ${MAX_EXPORT_ROWS.toLocaleString("en-US")}, then download again.`,
        );
      }

      if (!rows.length) {
        break;
      }

      for (const lead of rows.map(mapLead)) {
        lines.push(Object.values(EXPORT_COLUMNS).map((read) => csvCell(read(lead))).join(","));
      }
      count += rows.length;
    } while (count < total);
  } catch (error) {
    throw readableError(error);
  }

  // The byte order mark makes Excel read accents and non-Latin names correctly.
  return { csv: `\uFEFF${lines.join("\r\n")}\r\n`, count };
}

/** Everyone with a login to this app can own leads. */
export async function listTeamEmails() {
  const key = requireEnv("SUPABASE_SERVICE_ROLE_SECRET");
  const response = await fetch(
    `${requireEnv("SUPABASE_URL").replace(/\/$/, "")}/auth/v1/admin/users?per_page=1000`,
    { headers: { apikey: key, Authorization: `Bearer ${key}` }, cache: "no-store" },
  );

  if (!response.ok) {
    throw new Error(`Could not load the team list (HTTP ${response.status})`);
  }

  const { users } = await response.json();
  return (users || []).map((user) => user.email).filter(Boolean).sort();
}

/**
 * Changes only the fields that are given, so assigning an owner never undoes
 * somebody else marking the same person as contacted.
 */
export async function trackLeads(personKeys, { ownerEmail, contacted }, user) {
  const now = new Date().toISOString();
  const change = { updated_at: now };

  if (ownerEmail !== undefined) {
    change.owner_email = ownerEmail;
  }

  if (contacted !== undefined) {
    change.contacted_at = contacted ? now : null;
    change.contacted_by = contacted ? user?.email || null : null;
  }

  await supabaseInsertRows(
    "lead_tracking",
    [...new Set(personKeys)].map((personKey) => ({ person_key: personKey, ...change })),
    { upsert: true, onConflict: "person_key" },
  );
}
