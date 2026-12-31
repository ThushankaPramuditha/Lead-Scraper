import {
  PRODUCT_COLOR_YELLOW,
  getProductById,
  normalizeProductColor,
} from "./data.js";
import { claimableStatuses, initialJobStatus } from "./job-queue-mode.js";
import {
  supabaseGet,
  supabaseGetWithCount,
  supabaseInsertRows,
  supabasePatchRows,
} from "./supabase-rest.js";

const JOBS_TABLE = "scrape_jobs";

export function isActiveJobStatus(status) {
  return status === "running";
}

function defaultStepCounts() {
  return {
    chunking: { status: "pending" },
    scrape: { status: "pending" },
    settle: { status: "pending" },
    fetch: { status: "pending" },
    enrichment: { status: "pending" },
    save: { status: "pending" },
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
    productId: row.product_id,
    productName: row.product_name,
    peeranalystLink: row.peeranalyst_link,
    productColor: normalizeProductColor(row.product_color || row.stats?.productColor),
    chunkSalesNav: row.stats?.chunkSalesNav === true,
    goLoginProfile: row.stats?.goLoginProfile || null,
    weeklySearchId: row.stats?.weeklySearchId || null,
    doNotFunnel: row.do_not_funnel === true,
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

export async function listScrapeJobs({ page = 1, limit = 25 } = {}) {
  const safeLimit = Math.max(1, Math.min(limit, 100));
  const requestedPage = Math.max(1, Math.floor(page));
  const requestedOffset = (requestedPage - 1) * safeLimit;
  const query = `select=*&order=created_at.desc&limit=${safeLimit}&offset=${requestedOffset}`;
  const { rows, totalCount } = await supabaseGetWithCount(JOBS_TABLE, query);

  if (!Array.isArray(rows)) {
    throw new Error("Supabase jobs response was not a list");
  }

  const normalizedTotalCount = Number.isFinite(totalCount) ? Math.max(0, totalCount) : rows.length;
  const totalPages = normalizedTotalCount > 0 ? Math.ceil(normalizedTotalCount / safeLimit) : 1;
  const currentPage = Math.min(requestedPage, totalPages);
  let pageRows = rows;

  if (currentPage !== requestedPage && normalizedTotalCount > 0) {
    pageRows = await supabaseGet(
      JOBS_TABLE,
      `select=*&order=created_at.desc&limit=${safeLimit}&offset=${(currentPage - 1) * safeLimit}`,
    );

    if (!Array.isArray(pageRows)) {
      throw new Error("Supabase jobs response was not a list");
    }
  }

  return {
    items: pageRows.map((row) => mapJobRow(row)),
    totalCount: normalizedTotalCount,
    page: currentPage,
    limit: safeLimit,
  };
}

export async function getScrapeJob(jobId) {
  const rows = await supabaseGet(
    JOBS_TABLE,
    `select=*&id=eq.${encodeURIComponent(String(jobId))}&limit=1`,
  );

  if (!Array.isArray(rows) || !rows.length) {
    return null;
  }

  return mapJobRow(rows[0]);
}

export async function getActiveScrapeJob() {
  const rows = await supabaseGet(
    JOBS_TABLE,
    "select=*&status=eq.running&order=created_at.desc&limit=1",
  );

  if (!Array.isArray(rows) || !rows.length) {
    return null;
  }

  return mapJobRow(rows[0]);
}

export async function getNextPendingScrapeJob() {
  const rows = await supabaseGet(
    JOBS_TABLE,
    `select=*&status=in.(${claimableStatuses().join(",")})&order=created_at.asc&limit=1`,
  );

  if (!Array.isArray(rows) || !rows.length) {
    return null;
  }

  return mapJobRow(rows[0]);
}

export async function createScrapeJob({
  id = crypto.randomUUID(),
  weeklySearchId = null,
  searchUrl,
  productId,
  productName,
  peeranalystLink,
  productColor,
  chunkSalesNav = false,
  goLoginProfileId = null,
  goLoginProfileName = null,
  doNotFunnel = false,
  senderChoice,
  orgUnitId,
  user,
}) {
  const normalizedProductColor = normalizeProductColor(productColor);
  const product =
    normalizedProductColor === PRODUCT_COLOR_YELLOW
      ? {
          productId: String(productId || "").trim(),
          productName: String(productName || "").trim(),
          peeranalystLink: String(peeranalystLink || "").trim(),
        }
      : await getProductById(productId);

  if (!String(product.productId || "").trim()) {
    throw new Error("Product ID is required");
  }

  if (!String(product.productName || "").trim()) {
    throw new Error("Product name is required");
  }

  if (
    normalizedProductColor === PRODUCT_COLOR_YELLOW &&
    !String(product.peeranalystLink || "").trim()
  ) {
    throw new Error("PeerAnalyst link is required");
  }

  if (chunkSalesNav === true && !String(goLoginProfileId || "").trim()) {
    throw new Error("A GoLogin profile is required to chunk a Sales Navigator search");
  }

  const now = new Date().toISOString();
  const row = {
    id,
    created_at: now,
    updated_at: now,
    created_by_user_id: user?.id || null,
    created_by_email: user?.email || null,
    status: initialJobStatus({ chunkSalesNav }),
    phase: "queued",
    search_url: searchUrl,
    product_id: String(product.productId),
    product_name: product.productName || null,
    peeranalyst_link: product.peeranalystLink || null,
    do_not_funnel: doNotFunnel === true,
    sender_choice: senderChoice,
    org_unit_id: orgUnitId,
    stats: {
      currentLeadCount: 0,
      productColor: normalizedProductColor,
      chunkSalesNav: chunkSalesNav === true,
      goLoginProfile: chunkSalesNav === true
        ? {
            id: String(goLoginProfileId || "").trim(),
            name: String(goLoginProfileName || "").trim() || null,
          }
        : null,
      ...(weeklySearchId ? { weeklySearchId } : {}),
    },
    step_counts: defaultStepCounts(),
    webhook_status: "pending",
    active_guard: true,
  };

  const inserted = await supabaseInsertRows(JOBS_TABLE, [row]);
  return mapJobRow(inserted[0]);
}

export async function claimScrapeJobForRun(jobId) {
  const rows = await supabasePatchRows(
    JOBS_TABLE,
    `id=eq.${encodeURIComponent(String(jobId))}&status=in.(${claimableStatuses().join(",")})`,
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

/**
 * Re-queues a failed or stopped job. The search plan, the finished Heyreach
 * lists and the leads already saved are kept, so only missing work runs again.
 */
export async function retryScrapeJob(jobId) {
  const job = await getScrapeJob(jobId);

  if (!job) {
    return null;
  }

  const planCompleted = job.stepCounts?.chunking?.status === "completed";
  const lists =
    (planCompleted || !job.chunkSalesNav) && Array.isArray(job.stats?.chunkLists)
      ? job.stats.chunkLists.filter((item) => item?.listId)
      : [];

  return requeueJob(jobId, "failed,cancelled", "Only failed or stopped jobs can be retried", {
    status: initialJobStatus({ chunkSalesNav: job.chunkSalesNav }),
    error_message: null,
    webhook_status: "pending",
    webhook_response_status: null,
    webhook_delivered_at: null,
    stats: {
      ...job.stats,
      retryCount: Number(job.stats?.retryCount || 0) + 1,
      chunkLists: lists,
      reenrich: null,
    },
    step_counts: {
      ...defaultStepCounts(),
      ...(planCompleted ? { chunking: job.stepCounts.chunking } : {}),
      settle: { status: "pending", completedChunks: lists.length, lists },
    },
  });
}

/** Queues a finished job again, only to fetch the profiles that failed. */
export async function queueFailedEnrichments(jobId) {
  const job = await getScrapeJob(jobId);

  if (!job) {
    return null;
  }

  if (!(Number(job.stepCounts?.enrichment?.failed) > 0)) {
    throw new Error("This job has no failed enrichments to re-run");
  }

  return requeueJob(
    jobId,
    "completed",
    "Failed enrichments can be re-run once the job is completed",
    {
      status: initialJobStatus({ chunkSalesNav: job.chunkSalesNav }),
      stats: {
        ...job.stats,
        reenrich: {
          status: "queued",
          previousWebhookStatus: job.webhookStatus,
          previousWebhookStep: job.stepCounts?.webhook || null,
        },
      },
    },
  );
}

export function isReenrichmentPending(job) {
  return ["queued", "running"].includes(job?.stats?.reenrich?.status);
}

/** Ends a re-enrichment run. Its leads were already saved, so the job stays completed. */
export async function finishReenrichment(job, result, stepCounts = {}) {
  const { previousWebhookStatus, previousWebhookStep } = job.stats.reenrich;

  return updateScrapeJob(job.id, {
    status: "completed",
    phase: "completed",
    webhook_status: previousWebhookStatus,
    stats: {
      ...job.stats,
      ...(stepCounts.save ? { leadScoreSummary: stepCounts.save.leadScoreSummary } : {}),
      reenrich: { ...result, finishedAt: new Date().toISOString() },
    },
    step_counts: { ...job.stepCounts, webhook: previousWebhookStep, ...stepCounts },
  });
}

// The status filter makes a double click, or two people, queue the job only once.
async function requeueJob(jobId, fromStatuses, conflictMessage, patch) {
  const rows = await supabasePatchRows(
    JOBS_TABLE,
    `id=eq.${encodeURIComponent(String(jobId))}&status=in.(${fromStatuses})`,
    { ...patch, phase: "queued", updated_at: new Date().toISOString() },
  );

  if (!Array.isArray(rows) || !rows.length) {
    throw new Error(conflictMessage);
  }

  return mapJobRow(rows[0]);
}

export async function updateScrapeJob(jobId, patch) {
  const rows = await supabasePatchRows(
    JOBS_TABLE,
    `id=eq.${encodeURIComponent(String(jobId))}`,
    {
      ...patch,
      updated_at: new Date().toISOString(),
    },
  );

  if (!Array.isArray(rows) || !rows.length) {
    throw new Error(`Scrape job ${jobId} was not found`);
  }

  return mapJobRow(rows[0]);
}
