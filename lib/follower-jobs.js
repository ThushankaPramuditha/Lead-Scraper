import {
  supabaseGet,
  supabaseGetWithCount,
  supabaseInsertRows,
  supabasePatchRows,
} from "./supabase-rest.js";
import { canSkipPositionSetup } from "./follower-position.js";

const JOBS_TABLE = "follower_scrape_jobs";

// Sales Navigator filter for "people who follow your company". The CF value is a
// LinkedIn constant meaning the sender profile's own company, so this URL is fixed.
export const FOLLOWERS_SEARCH_URL =
  "https://www.linkedin.com/sales/search/people?query=(recentSearchParam%3A(doLogHistory%3Atrue)%2Cfilters%3AList((type%3AFOLLOWS_YOUR_COMPANY%2Cvalues%3AList((id%3ACF%2CselectionType%3AINCLUDED)))))&viewAllFilters=true";

export function defaultFollowerStepCounts() {
  return {
    position: { status: "pending" },
    chunking: { status: "pending" },
    scrape: { status: "pending" },
    settle: { status: "pending" },
    fetch: { status: "pending" },
    enrichment: { status: "pending" },
    save: { status: "pending" },
    cleanup: { status: "pending" },
    webhook: { status: "pending" },
  };
}

function mapJobRow(row) {
  if (!row) {
    return null;
  }

  return {
    id: row.id,
    createdAt: row.created_at,
    updatedAt: row.updated_at,
    createdByUserId: row.created_by_user_id,
    createdByEmail: row.created_by_email,
    status: row.status,
    phase: row.phase,
    searchUrl: row.search_url,
    companyName: row.company,
    companyUrn: row.company_urn,
    companyProfile: row.stats?.company || null,
    goLoginProfile: row.stats?.goLoginProfile || null,
    skipEnrichment: row.stats?.skipEnrichment === true,
    doNotFunnel: row.do_not_funnel === true,
    manualCompanyChange: row.step_counts?.position?.manual === true,
    retryCount: Number(row.stats?.retryCount || 0),
    senderChoice: row.sender_choice,
    orgUnitId: row.org_unit_id,
    selectedAccountId: row.selected_account_id,
    selectedAccountLabel: row.selected_account_label,
    listId: row.list_id,
    stats: row.stats || {},
    stepCounts: row.step_counts || {},
    errorMessage: row.error_message,
    webhookStatus: row.webhook_status,
    webhookResponseStatus: row.webhook_response_status,
    webhookDeliveredAt: row.webhook_delivered_at,
  };
}

export async function listFollowerScrapeJobs({ page = 1, limit = 25 } = {}) {
  const safeLimit = Math.max(1, Math.min(limit, 100));
  const requestedPage = Math.max(1, Math.floor(page));
  const requestedOffset = (requestedPage - 1) * safeLimit;
  const query = `select=*&order=created_at.desc&limit=${safeLimit}&offset=${requestedOffset}`;
  const { rows, totalCount } = await supabaseGetWithCount(JOBS_TABLE, query);

  if (!Array.isArray(rows)) {
    throw new Error("Supabase follower jobs response was not a list");
  }

  const normalizedTotalCount = Number.isFinite(totalCount)
    ? Math.max(0, totalCount)
    : rows.length;
  const totalPages = normalizedTotalCount > 0 ? Math.ceil(normalizedTotalCount / safeLimit) : 1;
  const currentPage = Math.min(requestedPage, totalPages);
  let pageRows = rows;

  if (currentPage !== requestedPage && normalizedTotalCount > 0) {
    pageRows = await supabaseGet(
      JOBS_TABLE,
      `select=*&order=created_at.desc&limit=${safeLimit}&offset=${(currentPage - 1) * safeLimit}`,
    );

    if (!Array.isArray(pageRows)) {
      throw new Error("Supabase follower jobs response was not a list");
    }
  }

  return {
    items: pageRows.map((row) => mapJobRow(row)),
    totalCount: normalizedTotalCount,
    page: currentPage,
    limit: safeLimit,
  };
}

export async function getFollowerScrapeJob(jobId) {
  const rows = await supabaseGet(
    JOBS_TABLE,
    `select=*&id=eq.${encodeURIComponent(String(jobId))}&limit=1`,
  );

  if (!Array.isArray(rows) || !rows.length) {
    return null;
  }

  return mapJobRow(rows[0]);
}

/** Newest first. */
export async function listRunningFollowerScrapeJobs() {
  const rows = await supabaseGet(
    JOBS_TABLE,
    "select=*&status=eq.running&order=created_at.desc",
  );

  return rows.map((row) => mapJobRow(row));
}

/** Oldest first. Several, because the first ones may need an account that is in use. */
export async function listPendingFollowerScrapeJobs() {
  const rows = await supabaseGet(
    JOBS_TABLE,
    "select=*&status=in.(pending,queued)&order=created_at.asc&limit=100",
  );

  return rows.map((row) => mapJobRow(row));
}

/** Ended jobs whose position still has to come off, oldest first. */
export async function listFollowerJobsToRevert() {
  // "running" here means that the worker stopped halfway through a revert.
  const rows = await supabaseGet(
    JOBS_TABLE,
    "select=*&status=in.(failed,cancelled)&step_counts->cleanup->>status=in.(requested,running)&order=updated_at.asc&limit=100",
  );

  return rows.map((row) => mapJobRow(row));
}

export async function createFollowerScrapeJob({
  searchUrl,
  company,
  senderChoice,
  goLoginProfileId = null,
  goLoginProfileName = null,
  manualPosition = null,
  doNotFunnel = false,
  orgUnitId,
  user,
}) {
  const normalizedCompanyName = String(company?.name || "").trim();
  const normalizedCompanyUrn = String(company?.companyUrn || "").trim();
  const normalizedSenderChoice = String(senderChoice || "").trim();

  if (!normalizedCompanyName) {
    throw new Error("Company name is required");
  }

  if (!normalizedCompanyUrn) {
    throw new Error("Company URN is required");
  }

  if (!normalizedSenderChoice || normalizedSenderChoice === "random") {
    throw new Error("A specific sender profile is required for follower scrapes");
  }

  // The job's first step writes a position through this profile, so it is required.
  if (!String(goLoginProfileId || "").trim()) {
    throw new Error("A GoLogin profile is required for follower scrapes");
  }

  // When the company was already changed by hand, the position step starts out
  // completed so the worker skips it, and it is flagged manual so the job never
  // reverts it afterwards — the change is meant to stick.
  const manualPositionId = String(manualPosition?.positionId || "").trim();

  // The manual change is only valid for the exact company and profile it was
  // made against; anything else and we fall back to the normal add-then-revert.
  const manualMatchesJob =
    Boolean(manualPositionId) &&
    String(manualPosition?.companyUrn || "") === normalizedCompanyUrn &&
    String(manualPosition?.goLoginProfileId || "") === String(goLoginProfileId || "").trim();
  const stepCounts = defaultFollowerStepCounts();

  if (manualMatchesJob) {
    stepCounts.position = {
      status: "completed",
      manual: true,
      positionId: manualPositionId,
      positionIdSource: manualPosition?.positionIdSource || "manual",
      positionIndex: manualPosition?.positionIndex ?? null,
      isPrimaryPosition: manualPosition?.isPrimaryPosition ?? null,
      vanityName: manualPosition?.vanityName || null,
      linkedinProfileId: manualPosition?.linkedinProfileId || null,
      title: manualPosition?.title || null,
      headline: manualPosition?.headline || null,
      startYear: manualPosition?.startYear ?? null,
      startMonth: manualPosition?.startMonth ?? null,
      changedAt: manualPosition?.changedAt || null,
      companyName: normalizedCompanyName,
      companyUrn: normalizedCompanyUrn,
      goLoginProfileId: String(goLoginProfileId || "").trim() || null,
      goLoginProfileName: goLoginProfileName || null,
    };
    stepCounts.cleanup = { status: "skipped", reason: "manual_company_change" };
  }

  const now = new Date().toISOString();
  const row = {
    id: crypto.randomUUID(),
    created_at: now,
    updated_at: now,
    created_by_user_id: user?.id || null,
    created_by_email: user?.email || null,
    status: "pending",
    phase: "queued",
    search_url: searchUrl,
    company: normalizedCompanyName,
    company_urn: normalizedCompanyUrn,
    do_not_funnel: doNotFunnel === true,
    sender_choice: normalizedSenderChoice,
    org_unit_id: orgUnitId,
    stats: {
      currentLeadCount: 0,
      // The resolved company profile is kept here so the tracker can show it
      // without another lookup, and so the job records what URL it came from.
      company: {
        url: company?.linkedinUrl || null,
        universalName: company?.universalName || null,
        logoUrl: company?.logoUrl || null,
        followerCount: company?.followerCount ?? null,
        employeeCount: company?.employeeCount ?? null,
        industries: company?.industries || [],
        location: company?.location || null,
        tagline: company?.tagline || null,
      },
      goLoginProfile: goLoginProfileId
        ? {
            id: String(goLoginProfileId),
            name: goLoginProfileName ? String(goLoginProfileName) : null,
          }
        : null,
    },
    step_counts: stepCounts,
    webhook_status: "pending",
    active_guard: true,
  };

  const inserted = await supabaseInsertRows(JOBS_TABLE, [row]);
  return mapJobRow(inserted[0]);
}

/**
 * Re-queues a failed or cancelled job, keeping the work that already succeeded.
 *
 * A position that is still on the LinkedIn profile is kept, so the retry never adds
 * it twice. One that was removed is added again if the retry needs it. A settled
 * Heyreach list is preserved so the retry resumes from the leads it already
 * produced instead of burning a new search.
 */
export async function retryFollowerScrapeJob(jobId) {
  const job = await getFollowerScrapeJob(jobId);

  if (!job) {
    return null;
  }

  if (job.status !== "failed" && job.status !== "cancelled") {
    throw new Error("Only failed or stopped jobs can be retried");
  }

  const stepCounts = job.stepCounts || {};
  const positionDone = canSkipPositionSetup(stepCounts);
  const positionReverted = stepCounts.cleanup?.status === "completed";
  const reusableLists = Array.isArray(stepCounts.settle?.lists)
    ? stepCounts.settle.lists.filter((item) => item?.listId)
    : [];
  const listReusable =
    stepCounts.settle?.status === "completed" &&
    (reusableLists.length > 0 || Boolean(job.listId));
  const retryCount = Number(job.stats?.retryCount || 0) + 1;

  const nextSteps = {
    position: positionDone
      ? { ...stepCounts.position }
      : { status: "pending" },
    chunking:
      stepCounts.chunking?.status === "completed"
        ? { ...stepCounts.chunking }
        : { status: "pending" },
    scrape: listReusable ? { ...stepCounts.scrape } : { status: "pending" },
    settle: listReusable ? { ...stepCounts.settle } : { status: "pending" },
    fetch: { status: "pending" },
    enrichment: { status: "pending" },
    save: { status: "pending" },
    // A manually changed company is meant to stick, so a retry must not start
    // reverting it either.
    cleanup:
      positionDone && stepCounts.position?.manual === true
        ? { status: "skipped", reason: "manual_company_change" }
        : positionDone && positionReverted
          ? { ...stepCounts.cleanup }
          : { status: "pending" },
    webhook: { status: "pending" },
  };

  return updateFollowerScrapeJob(jobId, {
    status: "pending",
    phase: "queued",
    error_message: null,
    webhook_status: "pending",
    webhook_response_status: null,
    webhook_delivered_at: null,
    stats: {
      ...(job.stats || {}),
      retryCount,
      resumedWithPosition: positionDone,
      resumedWithList: listReusable ? job.listId : null,
      resumedWithLists: listReusable
        ? reusableLists.map((item) => String(item.listId))
        : [],
    },
    step_counts: nextSteps,
  });
}

export async function claimFollowerScrapeJobForRun(jobId) {
  const rows = await supabasePatchRows(
    JOBS_TABLE,
    `id=eq.${encodeURIComponent(String(jobId))}&status=in.(pending,queued)`,
    {
      status: "running",
      phase: "starting",
      // A job that waited a long time must not look stale the moment it starts.
      updated_at: new Date().toISOString(),
    },
  );

  if (!Array.isArray(rows) || !rows.length) {
    return null;
  }

  return mapJobRow(rows[0]);
}

export async function updateFollowerScrapeJob(jobId, patch) {
  const rows = await supabasePatchRows(
    JOBS_TABLE,
    `id=eq.${encodeURIComponent(String(jobId))}`,
    {
      ...patch,
      updated_at: new Date().toISOString(),
    },
  );

  if (!Array.isArray(rows) || !rows.length) {
    throw new Error(`Follower scrape job ${jobId} was not found`);
  }

  return mapJobRow(rows[0]);
}
