import {
  buildLinkedInEnrichmentFailure,
  extractLinkedInUsername,
  fetchLinkedInEnrichment,
  mapLinkedInEnrichment,
} from "../lib/linkedin-enrichment.js";
import {
  buildLeadBaseRow,
  deleteSavedLead,
  ensureLeadTableSupportsEnrichment,
  getLeadTableForProductColor,
  getLeadTablesForProductColor,
  loadSavedJobLeads,
  saveRecoveredEnrichment,
  savedLeadKey,
  insertLeadRows,
} from "../lib/data.js";
import {
  mergeLeadScoreSummaries,
  scoreEnrichedLeadRow,
  summarizeLeadScores,
} from "../lib/lead-scoring.js";
import { findKnownLeads } from "../lib/lead-reuse.js";
import {
  finishReenrichment,
  getScrapeJob,
  isReenrichmentPending,
  updateScrapeJob,
} from "../lib/jobs.js";
import {
  chooseAccount,
  createScrape,
  ensureAccessToken,
  extractListId,
  fetchAllLeads,
  fetchList,
  fetchLinkedInUserListStatus,
  loadValidAccounts,
} from "../lib/heyreach.js";
import { appendJobLog, appendJobLogs, errorContext } from "../lib/job-logs.js";
import { optionalEnv } from "../lib/env.js";
import {
  acquireLock,
  areFree,
  hold,
  release,
  senderKey,
  withGoLoginBrowser,
} from "../lib/job-slots.js";
import { captureGoLoginSalesNavSession } from "../lib/gologin-salesnav.js";
import {
  DEFAULT_SALESNAV_CHUNK_LIMIT,
  chunkSalesNavigatorSearch,
} from "../lib/salesnav-chunker.js";
import {
  SALESNAV_CHUNK_COOLDOWN_MS,
  shouldPaceSalesNavChunk,
} from "../lib/salesnav-pacing.js";

const ENRICHMENT_BATCH_SIZE = 20;
const ENRICHMENT_BATCH_WINDOW = "12s";
const ENRICHMENT_SAVE_CHECKPOINT_SIZE = 25;
const LEAD_PAGE_SIZE = 100;
const MAX_HEYREACH_ATTEMPTS = 3;
const HEYREACH_STATUS_POLL_INTERVAL_MS = 10000;
const CONFIGURED_SALESNAV_CHUNK_LIMIT = Number(
  optionalEnv("FOLLOWER_SALESNAV_CHUNK_LIMIT", String(DEFAULT_SALESNAV_CHUNK_LIMIT)),
);
const SALESNAV_CHUNK_LIMIT =
  Number.isFinite(CONFIGURED_SALESNAV_CHUNK_LIMIT) && CONFIGURED_SALESNAV_CHUNK_LIMIT > 0
    ? Math.floor(CONFIGURED_SALESNAV_CHUNK_LIMIT)
    : DEFAULT_SALESNAV_CHUNK_LIMIT;
const JOB_COMPLETE_WEBHOOK_URL = optionalEnv("JOB_COMPLETE_WEBHOOK_URL");
const HEYREACH_STAGE_FAILED_MESSAGE = "Failed in Heyreach Stage";
const CANCEL_POLL_INTERVAL_MS = 500;
const SENDER_POLL_INTERVAL_MS = 5000;

class JobCancelledError extends Error {
  constructor(jobId) {
    super(`Scrape job ${jobId} was cancelled`);
    this.name = "JobCancelledError";
  }
}

function wait(milliseconds) {
  return new Promise((resolve) => {
    setTimeout(resolve, milliseconds);
  });
}

function compactObject(value) {
  return Object.fromEntries(
    Object.entries(value || {}).filter(([, entry]) => entry !== undefined),
  );
}

async function logJob(jobId, level, event, message, context = {}, source = "worker") {
  await appendJobLog(jobId, {
    source,
    level,
    event,
    message,
    context,
  });
}

function chunk(array, size) {
  const chunks = [];

  for (let index = 0; index < array.length; index += size) {
    chunks.push(array.slice(index, index + size));
  }

  return chunks;
}

function buildRecentFeed(entries, nextEntry) {
  return [nextEntry, ...entries].slice(0, 20);
}

function mapTrackedLead(lead) {
  return {
    leadName:
      [lead.firstName, lead.lastName].filter(Boolean).join(" ").trim() || "Unknown",
    jobTitle: lead.position || null,
    linkedinUrl: lead.profileUrl || null,
    imageUrl:
      lead.profilePictureUrl ||
      lead.pictureUrl ||
      lead.profileImageUrl ||
      lead.photoUrl ||
      null,
    linkedinUsername: extractLinkedInUsername(lead.profileUrl || ""),
  };
}

export function normalizeStepCountsForFailure(stepCounts) {
  const next = {
    ...(stepCounts || {}),
  };

  ["chunking", "scrape", "settle", "fetch", "enrichment", "save"].forEach((key) => {
    const current = next[key] || {};

    if (current.status === "completed" || current.status === "failed") {
      next[key] = current;
      return;
    }

    next[key] = {
      ...current,
      status: "failed",
    };
  });

  return next;
}

function sortRowsById(rows) {
  return rows
    .slice()
    .sort((left, right) => Number(left.id || 0) - Number(right.id || 0));
}

function chooseAccountForRetry(accounts, senderChoice, previousAccountId = null) {
  if (previousAccountId === null || previousAccountId === undefined) {
    return chooseAccount(accounts, senderChoice);
  }

  const availableAccounts = accounts.filter(
    (account) => String(account?.id) !== String(previousAccountId),
  );

  if (!availableAccounts.length) {
    return chooseAccount(accounts, senderChoice);
  }

  if (senderChoice !== "random") {
    const preferredAccount = availableAccounts.find(
      (account) => String(account?.id) === String(senderChoice),
    );

    if (preferredAccount) {
      return preferredAccount;
    }
  }

  return availableAccounts[Math.floor(Math.random() * availableAccounts.length)];
}

async function loadJobOrThrow(jobId) {
  const job = await getScrapeJob(jobId);

  if (!job) {
    throw new Error(`Scrape job ${jobId} was not found`);
  }

  return job;
}

async function ensureJobNotCancelled(jobId) {
  const job = await loadJobOrThrow(jobId);

  if (job.status === "cancelled") {
    throw new JobCancelledError(jobId);
  }

  return job;
}

async function sleepWithCancellation(
  jobId,
  milliseconds,
  { cancellationPollIntervalMs = CANCEL_POLL_INTERVAL_MS } = {},
) {
  let remaining = milliseconds;

  while (remaining > 0) {
    const sleepFor = Math.min(cancellationPollIntervalMs, remaining);

    await wait(sleepFor);
    remaining -= sleepFor;
    await ensureJobNotCancelled(jobId);
  }
}

async function prepareChunkPlanStep(jobId, job) {
  if (!job.chunkSalesNav) {
    return {
      status: "skipped",
      rootTotal: null,
      chunkLimit: SALESNAV_CHUNK_LIMIT,
      actualChunks: 1,
      chunks: [{ url: job.searchUrl, total: null, logic: [] }],
    };
  }

  const existing = job.stepCounts?.chunking;

  if (existing?.status === "completed" && Array.isArray(existing.chunks) && existing.chunks.length) {
    await logJob(
      jobId,
      "info",
      "salesnav_chunk_plan_reused",
      "Reusing the verified Sales Navigator chunk plan from the earlier attempt.",
      {
        rootTotal: existing.rootTotal,
        actualChunks: existing.actualChunks || existing.chunks.length,
        requestsMade: existing.requestsMade || 0,
      },
    );
    return existing;
  }

  await updateScrapeJob(jobId, {
    phase: "chunking-search",
    step_counts: {
      ...(job.stepCounts || {}),
      chunking: { status: "running", chunkLimit: SALESNAV_CHUNK_LIMIT },
    },
  });
  await logJob(
    jobId,
    "info",
    "salesnav_chunking_started",
    "Inspecting the Sales Navigator result count and creating verified chunks.",
    {
      chunkLimit: SALESNAV_CHUNK_LIMIT,
      goLoginProfileId: job.goLoginProfile?.id || null,
      searchUrl: job.searchUrl,
    },
  );

  try {
    const session = await withGoLoginBrowser(() => captureGoLoginSalesNavSession({
      goLoginProfileId: job.goLoginProfile?.id,
      searchUrl: job.searchUrl,
      onProgress: async ({ event, ...detail }) => {
        await logJob(
          jobId,
          "info",
          `salesnav_session_${event}`,
          `Sales Navigator session: ${event.replaceAll("_", " ")}.`,
          detail,
        );
      },
    }), { onWait: () => ensureJobNotCancelled(jobId) });
    const manifest = await chunkSalesNavigatorSearch({
      searchUrl: job.searchUrl,
      session,
      limit: SALESNAV_CHUNK_LIMIT,
      delayMs: 2000,
      maxRequests: 120,
      maxDepth: 40,
      maxCandidates: 7,
      useCategoricalHeadcount: false,
      lazyComplementSplits: false,
      peelComplementSplits: true,
      requireCompleteCoverage: true,
      beforeRequest: () => ensureJobNotCancelled(jobId),
    });
    const chunkingStep = {
      status: "completed",
      rootTotal: manifest.rootTotal,
      chunkLimit: manifest.chunkLimit,
      theoreticalMinimum: manifest.theoreticalMinimum,
      actualChunks: manifest.actualChunks,
      sumOfChunkCounts: manifest.sumOfChunkCounts,
      possibleOverlap: manifest.possibleOverlap,
      possibleCoverageGap: manifest.possibleCoverageGap,
      requestsMade: manifest.requestsMade,
      chunks: manifest.chunks,
      completedAt: new Date().toISOString(),
    };
    const current = await loadJobOrThrow(jobId);

    await updateScrapeJob(jobId, {
      stats: {
        ...(current.stats || {}),
        salesNavChunking: {
          rootTotal: manifest.rootTotal,
          actualChunks: manifest.actualChunks,
          possibleOverlap: manifest.possibleOverlap,
          possibleCoverageGap: manifest.possibleCoverageGap,
          requestsMade: manifest.requestsMade,
        },
      },
      step_counts: {
        ...(current.stepCounts || {}),
        chunking: chunkingStep,
      },
    });
    await logJob(
      jobId,
      "info",
      "salesnav_chunking_completed",
      manifest.actualChunks > 1
        ? `Split the Sales Navigator search into ${manifest.actualChunks} verified chunks.`
        : "The search is within the limit; no split was needed.",
      {
        rootTotal: manifest.rootTotal,
        chunkLimit: manifest.chunkLimit,
        actualChunks: manifest.actualChunks,
        sumOfChunkCounts: manifest.sumOfChunkCounts,
        possibleOverlap: manifest.possibleOverlap,
        possibleCoverageGap: manifest.possibleCoverageGap,
        requestsMade: manifest.requestsMade,
      },
    );
    return chunkingStep;
  } catch (error) {
    const message = error instanceof Error ? error.message : "Sales Navigator chunking failed";
    const current = await loadJobOrThrow(jobId);
    await updateScrapeJob(jobId, {
      step_counts: {
        ...(current.stepCounts || {}),
        chunking: {
          ...(current.stepCounts?.chunking || {}),
          status: "failed",
          error: message,
        },
      },
    });
    await logJob(jobId, "error", "salesnav_chunking_failed", message, {
      error: errorContext(error),
    });
    throw new Error(`Failed in Sales Navigator chunking stage: ${message}`, { cause: error });
  }
}

async function waitBeforeSalesNavChunk(jobId, { attempt, chunkIndex, chunkCount, completedLists }) {
  if (!shouldPaceSalesNavChunk({ attempt, chunkIndex })) {
    return;
  }

  const startedAtMs = Date.now();
  const cooldown = {
    status: "running",
    reason: attempt > 1 ? "retry" : "between_chunks",
    durationMs: SALESNAV_CHUNK_COOLDOWN_MS,
    startedAt: new Date(startedAtMs).toISOString(),
    readyAt: new Date(startedAtMs + SALESNAV_CHUNK_COOLDOWN_MS).toISOString(),
    beforeChunkIndex: chunkIndex,
    beforeChunkNumber: chunkIndex + 1,
    chunkCount,
    attempt,
  };
  const job = await loadJobOrThrow(jobId);

  await updateScrapeJob(jobId, {
    phase: "chunk-cooldown",
    stats: { ...(job.stats || {}), chunkCooldown: cooldown, chunkLists: completedLists },
    step_counts: {
      ...(job.stepCounts || {}),
      scrape: {
        ...(job.stepCounts?.scrape || {}),
        status: "waiting",
        completedChunks: completedLists.length,
        chunkCount,
        cooldown,
      },
    },
  });
  await logJob(
    jobId,
    "info",
    "salesnav_chunk_cooldown_started",
    `Waiting at least 15 minutes before starting chunk ${chunkIndex + 1} of ${chunkCount}.`,
    { ...cooldown, completedChunks: completedLists.length },
  );
  await sleepWithCancellation(jobId, SALESNAV_CHUNK_COOLDOWN_MS, {
    cancellationPollIntervalMs: 15000,
  });

  const current = await loadJobOrThrow(jobId);
  const completedCooldown = {
    ...cooldown,
    status: "completed",
    completedAt: new Date().toISOString(),
  };
  await updateScrapeJob(jobId, {
    phase: "starting-next-chunk",
    stats: {
      ...(current.stats || {}),
      chunkCooldown: completedCooldown,
      chunkLists: completedLists,
    },
    step_counts: {
      ...(current.stepCounts || {}),
      scrape: {
        ...(current.stepCounts?.scrape || {}),
        status: "pending",
        completedChunks: completedLists.length,
        chunkCount,
        cooldown: completedCooldown,
      },
    },
  });
}

async function loadJobStep(jobId) {

  const job = await getScrapeJob(jobId);

  if (!job) {
    throw new Error(`Scrape job ${jobId} was not found`);
  }

  return job;
}

function buildChunkListName(productName, chunkIndex, chunkCount) {
  return Number.isInteger(chunkIndex) && Number.isInteger(chunkCount) && chunkCount > 1
    ? `${productName} - ${chunkIndex + 1} of ${chunkCount}`
    : productName;
}

/** Chooses a sender that no other running job uses, waiting for one if needed. */
async function chooseFreeAccount(jobId, job, accounts, previousAccountId) {
  let waiting = false;

  while (true) {
    // The first attempt uses the sender the user picked; a retry may use another one.
    const picked =
      previousAccountId === null
        ? accounts.filter((account) => String(account.id) === String(job.senderChoice))
        : [];
    const usable = picked.length ? picked : accounts;
    const free = usable.filter((account) => areFree([senderKey(account.id)], jobId));

    if (free.length || !usable.length) {
      const account = chooseAccountForRetry(free, job.senderChoice, previousAccountId);
      hold(jobId, [senderKey(account.id)]);
      return account;
    }

    if (!waiting) {
      waiting = true;
      await updateScrapeJob(jobId, { phase: "waiting-for-free-sender" });
      await logJob(
        jobId,
        "info",
        "waiting_for_free_sender",
        "Every valid sender is used by another running job, so this one waits.",
      );
    }
    await sleepWithCancellation(jobId, SENDER_POLL_INTERVAL_MS);
  }
}

async function startScrapeStep(
  jobId,
  attempt,
  previousAccountId = null,
  { chunkItem = null, chunkIndex = 0, chunkCount = 1, completedLists = [] } = {},
) {
  const queuedJob = await loadJobOrThrow(jobId);
  const token = await ensureAccessToken();
  const accountPayload = await loadValidAccounts({
    token,
    orgUnitId: queuedJob.orgUnitId,
  });
  const selectedAccount = await chooseFreeAccount(
    jobId,
    queuedJob,
    accountPayload.items || [],
    previousAccountId,
  );
  const job = await loadJobOrThrow(jobId);
  const finalLinkedinAccountId = selectedAccount.id;
  const scrapeResponse = await createScrape({
    token,
    linkedinAccountId: finalLinkedinAccountId,
    searchUrl: chunkItem?.url || job.searchUrl,
    productName: buildChunkListName(job.productName, chunkIndex, chunkCount),
    orgUnitId: job.orgUnitId,
    onCurl: async ({ command, headers, payload, url, method }) => {
      await logJob(
        jobId,
        "warn",
        "heyreach_scrape_curl",
        "Captured the exact outgoing Heyreach scrape request curl for debugging.",
        {
          url,
          method,
          headers,
          payload,
          curl: command,
          senderChoice: job.senderChoice,
          selectedAccount: {
            id: selectedAccount.id,
            queueTargetId: selectedAccount.queueTargetId,
            linkedInUserId: selectedAccount.linkedInUserId,
            linkedInProfileId: selectedAccount.linkedInProfileId,
            label: selectedAccount.label,
          },
          finalLinkedinAccountId,
        },
      );
    },
  });
  const listId = extractListId(scrapeResponse);

  await updateScrapeJob(jobId, {
    status: "running",
    phase: "waiting-for-leads",
    selected_account_id: String(selectedAccount.id),
    selected_account_label: selectedAccount.label,
    list_id: listId,
    stats: {
      ...(job.stats || {}),
      currentLeadCount: 0,
      heyreachAttempt: attempt,
      heyreachListStatus: "waiting",
      chunkLists: completedLists,
    },
    step_counts: {
      ...(job.stepCounts || {}),
      scrape: {
        status: "completed",
        attempt,
        maxAttempts: MAX_HEYREACH_ATTEMPTS,
        selectedAccountId: String(selectedAccount.id),
        selectedAccountLabel: selectedAccount.label,
        listId,
        chunkIndex,
        chunkNumber: chunkIndex + 1,
        chunkCount,
        chunkUrl: chunkItem?.url || job.searchUrl,
        expectedResults: chunkItem?.total ?? null,
        completedChunks: completedLists.length,
      },
      settle: {
        status: "running",
        attempt,
        maxAttempts: MAX_HEYREACH_ATTEMPTS,
        pollCount: 0,
        heyreachStatus: "waiting",
        chunkIndex,
        chunkNumber: chunkIndex + 1,
        chunkCount,
        chunkUrl: chunkItem?.url || job.searchUrl,
        expectedResults: chunkItem?.total ?? null,
        completedChunks: completedLists.length,
        lists: completedLists,
      },
      fetch: {
        status: "pending",
        attempt,
        maxAttempts: MAX_HEYREACH_ATTEMPTS,
      },
      enrichment: {
        status: "pending",
      },
      save: {
        status: "pending",
      },
    },
  });
  await logJob(
    jobId,
    "info",
    "heyreach_scrape_started",
    "Started a Heyreach scrape attempt.",
    {
      attempt,
      maxAttempts: MAX_HEYREACH_ATTEMPTS,
      selectedAccountId: String(selectedAccount.id),
      selectedAccountLabel: selectedAccount.label,
      previousAccountId,
      listId,
      finalLinkedinAccountId,
      chunkIndex,
      chunkNumber: chunkIndex + 1,
      chunkCount,
      chunkUrl: chunkItem?.url || job.searchUrl,
    },
  );

  return {
    listId,
    token,
    selectedAccountId: String(selectedAccount.id),
    selectedAccountLabel: selectedAccount.label,
  };
}

async function restartHeyreachStageStep(
  jobId,
  attempt,
  { chunkIndex = 0, chunkCount = 1, completedLists = [] } = {},
) {
  const job = await getScrapeJob(jobId);

  if (!job) {
    throw new Error(`Scrape job ${jobId} was not found`);
  }

  await updateScrapeJob(jobId, {
    phase: "starting",
    error_message: null,
    stats: {
      ...(job.stats || {}),
      currentLeadCount: 0,
      heyreachAttempt: attempt,
      heyreachListStatus: "waiting",
    },
    step_counts: {
      ...(job.stepCounts || {}),
      scrape: {
        status: "pending",
        attempt,
        maxAttempts: MAX_HEYREACH_ATTEMPTS,
        chunkIndex,
        chunkNumber: chunkIndex + 1,
        chunkCount,
        completedChunks: completedLists.length,
      },
      settle: {
        status: "pending",
        attempt,
        maxAttempts: MAX_HEYREACH_ATTEMPTS,
        pollCount: 0,
        currentLeadCount: 0,
        finalizedBecause: null,
        heyreachStatus: "waiting",
        chunkIndex,
        chunkNumber: chunkIndex + 1,
        chunkCount,
        completedChunks: completedLists.length,
        lists: completedLists,
      },
      fetch: {
        status: "pending",
        attempt,
        maxAttempts: MAX_HEYREACH_ATTEMPTS,
      },
      enrichment: {
        status: "pending",
      },
      save: {
        status: "pending",
      },
    },
  });
  await logJob(
    jobId,
    "warn",
    "heyreach_retry_started",
    "Retrying the Heyreach stage with a new attempt.",
    {
      attempt,
      maxAttempts: MAX_HEYREACH_ATTEMPTS,
    },
  );
}

async function fetchHeyreachListStatusStep(
  jobId,
  {
    token,
    orgUnitId,
    listId,
    settleState,
    chunkIndex = 0,
    chunkCount = 1,
    completedLists = [],
  },
) {
  const job = await getScrapeJob(jobId);

  if (!job) {
    throw new Error(`Scrape job ${jobId} was not found`);
  }

  const snapshot = await fetchLinkedInUserListStatus({
    token,
    orgUnitId,
    listId,
  });
  const count = Number(snapshot.count || snapshot.currentResults || 0);
  const elapsedMs = Math.max(0, Date.now() - (settleState.startedAt || Date.now()));
  const elapsedSeconds = Math.floor(elapsedMs / 1000);
  const currentPollCount = settleState.pollCount + 1;
  const finalizedBecause = snapshot.finalizedBecause;
  const shouldFinalize = !snapshot.isRunning;
  const completedLeadCount = completedLists.reduce(
    (sum, item) => sum + Number(item?.leadCount || 0),
    0,
  );

  await updateScrapeJob(jobId, {
    phase: "waiting-for-leads",
    stats: {
      ...(job.stats || {}),
      currentLeadCount: completedLeadCount + count,
      chunkLists: completedLists,
      heyreachListStatus: snapshot.status,
      heyreachCurrentResults: snapshot.currentResults,
      heyreachTotalResults: snapshot.totalResults,
      heyreachRemainingResults: snapshot.remainingResults,
      heyreachStatus: snapshot.listStatus,
      heyreachSearchStatus: snapshot.searchStatus,
    },
    step_counts: {
      ...(job.stepCounts || {}),
      settle: {
        ...(job.stepCounts?.settle || {}),
        status: shouldFinalize ? "completed" : "running",
        pollCount: currentPollCount,
        currentLeadCount: count,
        elapsedSeconds,
        heyreachStatus: snapshot.status,
        listFound: snapshot.found,
        listPageNumber: snapshot.pageNumber,
        currentResults: snapshot.currentResults,
        totalResults: snapshot.totalResults,
        expectedResults: snapshot.expectedResults,
        remainingResults: snapshot.remainingResults,
        hasProgressSignal: snapshot.hasProgressSignal,
        heyreachReportsComplete: snapshot.heyreachReportsComplete,
        failedMessage: snapshot.failedMessage,
        listStatus: snapshot.listStatus,
        searchStatus: snapshot.searchStatus,
        finalizedBecause,
        chunkIndex,
        chunkNumber: chunkIndex + 1,
        chunkCount,
        completedChunks: completedLists.length,
        lists: completedLists,
      },
    },
  });
  await logJob(
    jobId,
    "info",
    "heyreach_list_status_polled",
    shouldFinalize
      ? "Heyreach reports the list progress is complete."
      : "Heyreach still reports the list as running or not visible yet.",
    {
      listId,
      pollCount: currentPollCount,
      attempt: settleState.attempt,
      count,
      elapsedSeconds,
      heyreachStatus: snapshot.status,
      listFound: snapshot.found,
      listPageNumber: snapshot.pageNumber,
      currentResults: snapshot.currentResults,
      totalResults: snapshot.totalResults,
      expectedResults: snapshot.expectedResults,
      remainingResults: snapshot.remainingResults,
      hasProgressSignal: snapshot.hasProgressSignal,
      heyreachReportsComplete: snapshot.heyreachReportsComplete,
      failedMessage: snapshot.failedMessage,
      listStatus: snapshot.listStatus,
      searchStatus: snapshot.searchStatus,
      shouldFinalize,
      finalizedBecause,
      chunkIndex,
      chunkNumber: chunkIndex + 1,
      chunkCount,
      completedChunks: completedLists.length,
    },
  );

  return {
    count,
    shouldFinalize,
    finalizedBecause,
    snapshot,
  };
}

async function prepareLeadInsertStep(jobId, finalLeadCount, progress) {
  const job = await getScrapeJob(jobId);

  if (!job) {
    throw new Error(`Scrape job ${jobId} was not found`);
  }

  const productColor = job.productColor;
  const doNotFunnel = job.doNotFunnel;
  const leadTables = getLeadTablesForProductColor(productColor, { doNotFunnel });
  await Promise.all([
    ensureLeadTableSupportsEnrichment(productColor, { doNotFunnel }),
    ensureLeadTableSupportsEnrichment(productColor, {
      premium: false,
      doNotFunnel,
    }),
  ]);

  await updateScrapeJob(jobId, {
    phase: "fetching-leads",
    step_counts: {
      ...(job.stepCounts || {}),
      fetch: {
        ...(job.stepCounts?.fetch || {}),
        status: "running",
        leadCount: finalLeadCount,
        pagesFetched: 0,
      },
      enrichment: {
        ...(job.stepCounts?.enrichment || {}),
        status: "running",
        total: finalLeadCount,
        completed: 0,
        ...progress.enrichment,
        batchSize: ENRICHMENT_BATCH_SIZE,
        batchWindow: ENRICHMENT_BATCH_WINDOW,
        totalBatches: Math.ceil(finalLeadCount / ENRICHMENT_BATCH_SIZE),
        currentBatchLeads: [],
        recentFeed: [],
      },
      save: {
        ...(job.stepCounts?.save || {}),
        status: "running",
        productColor,
        doNotFunnel,
        leadTable: leadTables.premium,
        leadTables,
        insertedCount: progress.save.insertedCount,
        premiumInsertedCount: progress.save.insertedCounts.premium,
        nonPremiumInsertedCount: progress.save.insertedCounts.nonPremium,
        firstInsertedId: progress.save.firstInsertedId,
        firstInsertedIds: progress.save.firstInsertedIds,
        leadScoreSummary: progress.save.leadScoreSummary,
      },
    },
  });
  await logJob(
    jobId,
    "info",
    "lead_insert_prepared",
    "Prepared the lead insert and enrichment pipeline.",
    {
      finalLeadCount,
      productColor,
      doNotFunnel,
      leadTables,
      enrichmentBatchSize: ENRICHMENT_BATCH_SIZE,
      enrichmentSaveCheckpointSize: ENRICHMENT_SAVE_CHECKPOINT_SIZE,
    },
  );

  return {
    productColor,
    doNotFunnel,
    leadTables,
  };
}

async function fetchLeadPageStep(jobId, listId, offset, limit) {
  const response = await fetchList({
    listId,
    offset,
    limit,
  });
  const items = Array.isArray(response.items) ? response.items : [];
  const totalCount = Number(response.totalCount || 0);
  const pagesFetched = totalCount
    ? Math.max(1, Math.ceil((offset + items.length) / limit))
    : 1;
  const job = await getScrapeJob(jobId);

  if (!job) {
    throw new Error(`Scrape job ${jobId} was not found`);
  }

  await updateScrapeJob(jobId, {
    phase: "fetching-leads",
    step_counts: {
      ...(job.stepCounts || {}),
      fetch: {
        ...(job.stepCounts?.fetch || {}),
        status: "running",
        leadCount: totalCount,
        pagesFetched,
        lastPageSize: items.length,
      },
    },
  });
  await logJob(
    jobId,
    "info",
    "lead_page_fetched",
    "Fetched a page of leads from Heyreach.",
    {
      listId,
      offset,
      limit,
      pageSize: items.length,
      totalCount,
      pagesFetched,
    },
  );

  return {
    items,
    totalCount,
    pagesFetched,
  };
}

function normalizedLeadIdentity(lead, fallback) {
  const stableId =
    lead?.entityUrn ||
    lead?.entityURN ||
    lead?.leadLinkedInId ||
    lead?.linkedInId ||
    lead?.linkedinId;

  if (stableId) {
    return `id:${String(stableId).trim().toLocaleLowerCase()}`;
  }

  if (lead?.profileUrl) {
    try {
      const url = new URL(lead.profileUrl);
      return `url:${url.hostname.toLocaleLowerCase()}${url.pathname
        .replace(/\/$/, "")
        .toLocaleLowerCase()}`;
    } catch {
      return `url:${String(lead.profileUrl).trim().toLocaleLowerCase()}`;
    }
  }

  return fallback;
}

async function collectChunkLeadsStep(jobId, lists) {
  const seen = new Set();
  const leads = [];
  let rawLeadCount = 0;
  let pagesFetched = 0;

  for (let listIndex = 0; listIndex < lists.length; listIndex += 1) {
    await ensureJobNotCancelled(jobId);
    const list = lists[listIndex];
    const response = await fetchAllLeads({ listId: list.listId, limit: 1000 });
    rawLeadCount += response.items.length;
    pagesFetched += response.pagesFetched || 0;

    response.items.forEach((lead, leadIndex) => {
      const identity = normalizedLeadIdentity(
        lead,
        `anonymous:${list.listId}:${leadIndex}`,
      );

      if (seen.has(identity)) {
        return;
      }
      seen.add(identity);
      leads.push({
        lead,
        searchUrl: list.searchUrl,
        senderId: list.selectedAccountId,
      });
    });

    const job = await loadJobOrThrow(jobId);
    await updateScrapeJob(jobId, {
      phase: "fetching-leads",
      step_counts: {
        ...(job.stepCounts || {}),
        fetch: {
          ...(job.stepCounts?.fetch || {}),
          status: "running",
          leadCount: leads.length,
          rawLeadCount,
          duplicateCount: rawLeadCount - leads.length,
          listsFetched: listIndex + 1,
          listCount: lists.length,
          pagesFetched,
        },
      },
    });
    await logJob(
      jobId,
      "info",
      "chunk_leads_fetched",
      "Fetched and merged a Sales Navigator chunk from Heyreach.",
      {
        listId: list.listId,
        chunkNumber: list.chunkIndex + 1,
        chunkCount: lists.length,
        listLeadCount: response.items.length,
        uniqueLeadCount: leads.length,
        duplicateCount: rawLeadCount - leads.length,
        pagesFetched,
      },
    );
  }

  return { leads, rawLeadCount, pagesFetched };
}

async function processCollectedLeadsStep({
  jobId,
  leads,
  queuedJob,
  started,
  enrichment,
  save,
  savedKeys,
}) {
  const leadBatches = chunk(leads, ENRICHMENT_BATCH_SIZE);
  const pendingRows = [];

  for (let batchIndex = 0; batchIndex < leadBatches.length; batchIndex += 1) {
    await ensureJobNotCancelled(jobId);
    const batchLeads = leadBatches[batchIndex];
    const batchStartIndex = batchIndex * ENRICHMENT_BATCH_SIZE;
    const trackedLeads = batchLeads.map((item) => mapTrackedLead(item.lead));
    const batchContexts = batchLeads.map((item, leadIndex) => ({
      lead: item.lead,
      searchUrl: item.searchUrl,
      senderId: item.senderId,
      rowId: batchStartIndex + leadIndex,
      index: batchStartIndex + leadIndex,
    }));

    await markEnrichmentBatchStartStep(jobId, {
      ...enrichment,
      currentBatchLeads: trackedLeads,
    });
    const batchResult = await enrichLeadBatchStep(
      {
        jobId,
        product: {
          productId: queuedJob.productId,
          productName: queuedJob.productName,
          peeranalystLink: queuedJob.peeranalystLink,
        },
        searchUrl: queuedJob.searchUrl,
        selectedAccountId: started.selectedAccountId,
        productColor: queuedJob.productColor,
        doNotFunnel: queuedJob.doNotFunnel,
        savedKeys,
        onlyNewLeads: Boolean(queuedJob.weeklySearchId),
      },
      batchContexts,
    );

    pendingRows.push(...batchResult.rows);
    enrichment.completed += batchLeads.length;
    batchResult.progressEntries.forEach((entry) => {
      enrichment.recentFeed = buildRecentFeed(enrichment.recentFeed, entry);
    });
    enrichment.succeeded += batchResult.totals.succeeded;
    enrichment.failed += batchResult.totals.failed;
    enrichment.skipped += batchResult.totals.skipped;
    enrichment.reused += batchResult.totals.reused;
    enrichment.alreadyHad += batchResult.totals.alreadyHad;
    enrichment.batchesCompleted += 1;

    const shouldFlushRows =
      pendingRows.length >= ENRICHMENT_SAVE_CHECKPOINT_SIZE ||
      batchIndex === leadBatches.length - 1;

    if (shouldFlushRows) {
      await scoreAndSaveRows(jobId, pendingRows.splice(0), save);
    }
  }
}

async function processLeadPagesStep({
  jobId,
  listId,
  startPageIndex,
  endPageIndexExclusive,
  queuedJob,
  started,
  enrichment,
  save,
  savedKeys,
}) {
  let pagesFetched = startPageIndex;

  for (let pageIndex = startPageIndex; pageIndex < endPageIndexExclusive; pageIndex += 1) {
    await ensureJobNotCancelled(jobId);
    const offset = pageIndex * LEAD_PAGE_SIZE;
    const page = await fetchLeadPageStep(jobId, listId, offset, LEAD_PAGE_SIZE);
    pagesFetched = Math.max(pagesFetched, pageIndex + 1, page.pagesFetched || 0);
    const pendingRows = [];
    const pageBatches = chunk(page.items, ENRICHMENT_BATCH_SIZE);

    for (let batchIndex = 0; batchIndex < pageBatches.length; batchIndex += 1) {
      await ensureJobNotCancelled(jobId);
      const batchLeads = pageBatches[batchIndex];
      const batchStartIndex = offset + batchIndex * ENRICHMENT_BATCH_SIZE;
      const trackedLeads = batchLeads.map(mapTrackedLead);
      const batchContexts = batchLeads.map((lead, leadIndex) => ({
        lead,
        rowId: batchStartIndex + leadIndex,
        index: batchStartIndex + leadIndex,
      }));

      await markEnrichmentBatchStartStep(jobId, {
        ...enrichment,
        currentBatchLeads: trackedLeads,
      });

      const batchResult = await enrichLeadBatchStep(
        {
          jobId,
          product: {
            productId: queuedJob.productId,
            productName: queuedJob.productName,
            peeranalystLink: queuedJob.peeranalystLink,
          },
          searchUrl: queuedJob.searchUrl,
          selectedAccountId: started.selectedAccountId,
          productColor: queuedJob.productColor,
          doNotFunnel: queuedJob.doNotFunnel,
          savedKeys,
          onlyNewLeads: Boolean(queuedJob.weeklySearchId),
        },
        batchContexts,
      );

      pendingRows.push(...batchResult.rows);
      enrichment.completed += batchLeads.length;
      batchResult.progressEntries.forEach((progressEntry) => {
        enrichment.recentFeed = buildRecentFeed(
          enrichment.recentFeed,
          progressEntry,
        );
      });
      enrichment.succeeded += batchResult.totals.succeeded;
      enrichment.failed += batchResult.totals.failed;
      enrichment.skipped += batchResult.totals.skipped;
      enrichment.reused += batchResult.totals.reused;
      enrichment.alreadyHad += batchResult.totals.alreadyHad;
      enrichment.batchesCompleted += 1;

      const shouldFlushRows =
        pendingRows.length >= ENRICHMENT_SAVE_CHECKPOINT_SIZE ||
        batchIndex === pageBatches.length - 1;

      if (shouldFlushRows) {
        await ensureJobNotCancelled(jobId);
        await scoreAndSaveRows(jobId, pendingRows.splice(0), save);
      }
    }
  }

  return pagesFetched;
}

async function markEnrichmentBatchStartStep(jobId, enrichmentState) {
  const job = await getScrapeJob(jobId);

  if (!job) {
    throw new Error(`Scrape job ${jobId} was not found`);
  }

  await updateScrapeJob(jobId, {
    phase: "enriching-leads",
    step_counts: {
      ...(job.stepCounts || {}),
      enrichment: {
        ...(job.stepCounts?.enrichment || {}),
        ...enrichmentState,
        status: "running",
      },
    },
  });
  await logJob(
    jobId,
    "info",
    "enrichment_batch_started",
    "Started enriching a batch of leads.",
    {
      completed: enrichmentState.completed,
      total: enrichmentState.total,
      batchesCompleted: enrichmentState.batchesCompleted,
      currentBatchSize: Array.isArray(enrichmentState.currentBatchLeads)
        ? enrichmentState.currentBatchLeads.length
        : 0,
      currentBatchLeads: enrichmentState.currentBatchLeads || [],
    },
  );
}

async function enrichLeadRecord(jobContext, leadContext, reusedColumns = null) {
  const leadName =
    [leadContext.lead.firstName, leadContext.lead.lastName].filter(Boolean).join(" ").trim() ||
    "Unknown";
  const linkedinUsername = extractLinkedInUsername(leadContext.lead.profileUrl || "");
  const baseRow = buildLeadBaseRow({
    lead: leadContext.lead,
    product: jobContext.product,
    searchUrl: leadContext.searchUrl || jobContext.searchUrl,
    id: leadContext.rowId,
    batch: jobContext.jobId,
    senderId: leadContext.senderId || jobContext.selectedAccountId,
  });

  if (!linkedinUsername) {
    const enrichmentColumns = buildLinkedInEnrichmentFailure({
      username: null,
      errorMessage: "Could not extract LinkedIn username from the scraped profile URL",
      status: "skipped",
    });

    return {
      index: leadContext.index,
      row: {
        ...baseRow,
        ...enrichmentColumns,
      },
      progressEntry: {
        leadName,
        linkedinUsername: "",
        status: "skipped",
        error: enrichmentColumns.linkedin_enrichment_error,
      },
      counts: {
        succeeded: 0,
        failed: 0,
        skipped: 1,
      },
    };
  }

  try {
    const enrichmentColumns =
      reusedColumns ||
      mapLinkedInEnrichment({
        rawPayload: await fetchLinkedInEnrichment(linkedinUsername),
        username: linkedinUsername,
      });

    return {
      index: leadContext.index,
      row: {
        ...baseRow,
        ...enrichmentColumns,
      },
      progressEntry: {
        leadName,
        linkedinUsername,
        status: "success",
        error: null,
      },
      counts: {
        succeeded: 1,
        failed: 0,
        skipped: 0,
      },
    };
  } catch (error) {
    const enrichmentColumns = buildLinkedInEnrichmentFailure({
      username: linkedinUsername,
      errorMessage:
        error instanceof Error ? error.message : "LinkedIn enrichment failed",
      rawPayload: error?.rawPayload || null,
    });

    return {
      index: leadContext.index,
      row: {
        ...baseRow,
        ...enrichmentColumns,
      },
      progressEntry: {
        leadName,
        linkedinUsername,
        status: "failed",
        error: enrichmentColumns.linkedin_enrichment_error,
      },
      counts: {
        succeeded: 0,
        failed: 1,
        skipped: 0,
      },
    };
  }
}

async function enrichLeadBatchStep(jobContext, allContexts) {
  const unsavedContexts = allContexts.filter(
    ({ lead }) =>
      !jobContext.savedKeys.has(savedLeadKey(buildLeadBaseRow({ lead, product: {} }))),
  );
  const usernameOf = ({ lead }) => extractLinkedInUsername(lead.profileUrl || "");
  const knownKeyOf = (leadContext) =>
    usernameOf(leadContext) || leadContext.lead.profileUrl || null;
  const known = await findKnownLeadsStep(jobContext.jobId, {
    usernames: unsavedContexts.map(usernameOf),
    profileUrls: unsavedContexts
      .filter((leadContext) => !usernameOf(leadContext))
      .map(({ lead }) => lead.profileUrl),
    onlyNewLeads: jobContext.onlyNewLeads,
    productId: jobContext.product.productId,
    productColor: jobContext.productColor,
    doNotFunnel: jobContext.doNotFunnel,
  });
  const batchContexts = unsavedContexts.filter(
    (leadContext) => known.get(knownKeyOf(leadContext))?.action !== "skip",
  );
  const reusedColumnsOf = (leadContext) => known.get(knownKeyOf(leadContext))?.columns || null;
  const results = await Promise.all(
    batchContexts.map((leadContext) =>
      enrichLeadRecord(jobContext, leadContext, reusedColumnsOf(leadContext)),
    ),
  );
  const progressEntries = results.map((result) => result.progressEntry);
  const totals = results.reduce(
    (accumulator, result) => ({
      succeeded: accumulator.succeeded + result.counts.succeeded,
      failed: accumulator.failed + result.counts.failed,
      skipped: accumulator.skipped + result.counts.skipped,
    }),
    {
      succeeded: 0,
      failed: 0,
      skipped: 0,
    },
  );
  totals.reused = batchContexts.filter(reusedColumnsOf).length;
  totals.alreadyHad = unsavedContexts.length - batchContexts.length;
  await appendJobLogs(
    jobContext.jobId,
    progressEntries.map((entry, index) => ({
      source: "worker",
      level: entry.status === "failed" ? "error" : entry.status === "skipped" ? "warn" : "info",
      event: "lead_enrichment_result",
      message: `Lead enrichment ${entry.status} for ${entry.leadName}.`,
      context: {
        index: batchContexts[index]?.index ?? null,
        leadName: entry.leadName,
        linkedinUsername: entry.linkedinUsername || null,
        status: entry.status,
        error: entry.error || null,
      },
    })),
  );
  await logJob(
    jobContext.jobId,
    "info",
    "enrichment_batch_completed",
    "Finished enriching a batch of leads.",
    {
      batchSize: batchContexts.length,
      totals,
    },
  );

  return {
    rows: results.map((result) => result.row),
    progressEntries,
    totals,
  };
}

async function scoreAndSaveRows(jobId, rows, save) {
  if (!rows.length) {
    return; // Every lead in this stretch was already in the database.
  }

  const inserted = await insertLeadRows(
    sortRowsById(rows).map((row) => scoreEnrichedLeadRow(row)),
    { productColor: save.productColor, doNotFunnel: save.doNotFunnel },
  );
  const rowsToSave = [...inserted.premium, ...inserted.nonPremium];

  for (const geography of ["premium", "nonPremium"]) {
    save.insertedCounts[geography] += inserted[geography].length;
    save.firstInsertedIds[geography] ??= inserted[geography][0]?.id ?? null;
  }
  save.firstInsertedId ??= rowsToSave[0].id;
  save.insertedCount += rowsToSave.length;
  save.leadScoreSummary = mergeLeadScoreSummaries(
    save.leadScoreSummary,
    summarizeLeadScores(rowsToSave),
  );
  await recordSavedBatchStep(jobId, rowsToSave, save);
}

/** Counts what a job has in the database, so a resumed job continues its totals. */
function summarizeSavedLeads(rows, jobCreatedAt) {
  const count = (test) => rows.filter(test).length;
  const firstId = (geography) =>
    rows.find((row) => row.geography === geography)?.id ?? null;
  const firstInsertedIds = {
    premium: firstId("premium"),
    nonPremium: firstId("nonPremium"),
  };

  return {
    savedKeys: new Set(rows.map((row) => savedLeadKey(row))),
    enrichment: {
      succeeded: count((row) => row.linkedin_enrichment_status === "success"),
      failed: count((row) => row.linkedin_enrichment_status === "failed"),
      skipped: count((row) => row.linkedin_enrichment_status === "skipped"),
      // Profile data older than the job was copied from an earlier one.
      reused: count(
        (row) =>
          row.linkedin_enrichment_status === "success" &&
          Date.parse(row.linkedin_enriched_at) < Date.parse(jobCreatedAt),
      ),
    },
    save: {
      insertedCount: rows.length,
      insertedCounts: {
        premium: count((row) => row.geography === "premium"),
        nonPremium: count((row) => row.geography === "nonPremium"),
      },
      firstInsertedId: firstInsertedIds.premium ?? firstInsertedIds.nonPremium,
      firstInsertedIds,
      leadScoreSummary: summarizeLeadScores(
        rows.filter((row) => row.linkedin_enrichment_status === "success"),
      ),
    },
  };
}

async function loadSavedProgress(job) {
  const rows = Number(job.stats?.retryCount || 0)
    ? await loadSavedJobLeads(job.id, {
        productColor: job.productColor,
        doNotFunnel: job.doNotFunnel,
      })
    : [];

  if (rows.length) {
    await logJob(
      job.id,
      "info",
      "saved_leads_kept",
      `Keeping ${rows.length} leads this job saved before it was retried.`,
      { savedCount: rows.length },
    );
  }

  return summarizeSavedLeads(rows, job.createdAt);
}

/** A failed lookup must not stop a scrape; it only means paying for a profile again. */
async function findKnownLeadsStep(jobId, options) {
  try {
    return await findKnownLeads(options);
  } catch (error) {
    if (options.onlyNewLeads) {
      throw error; // Saving people twice would break the promise of a weekly search.
    }

    await logJob(
      jobId,
      "warn",
      "known_lead_lookup_failed",
      "Could not check for leads that are already saved, so this batch is enriched as new.",
      { error: errorContext(error) },
    );
    return new Map();
  }
}

async function recordSavedBatchStep(jobId, rows, saveState) {
  const job = await getScrapeJob(jobId);

  if (!job) {
    throw new Error(`Scrape job ${jobId} was not found`);
  }

  await updateScrapeJob(jobId, {
    phase: "scoring-and-saving-leads",
    step_counts: {
      ...(job.stepCounts || {}),
      save: {
        status: "running",
        productColor: saveState.productColor,
        doNotFunnel: saveState.doNotFunnel,
        leadTable: saveState.leadTable,
        leadTables: saveState.leadTables,
        insertedCount: saveState.insertedCount,
        premiumInsertedCount: saveState.insertedCounts.premium,
        nonPremiumInsertedCount: saveState.insertedCounts.nonPremium,
        firstInsertedId: saveState.firstInsertedId,
        firstInsertedIds: saveState.firstInsertedIds,
        leadScoreSummary: saveState.leadScoreSummary,
      },
    },
  });
  await logJob(
    jobId,
    "info",
    "lead_rows_saved",
    "Saved a checkpoint batch of enriched leads to Supabase.",
    {
      savedRowCount: rows.length,
      insertedCount: saveState.insertedCount,
      premiumInsertedCount: saveState.insertedCounts.premium,
      nonPremiumInsertedCount: saveState.insertedCounts.nonPremium,
      firstInsertedId: saveState.firstInsertedId,
      firstInsertedIds: saveState.firstInsertedIds,
      productColor: saveState.productColor,
      doNotFunnel: saveState.doNotFunnel,
      leadTable: saveState.leadTable,
      leadTables: saveState.leadTables,
      leadScoreSummary: saveState.leadScoreSummary,
      firstRowId: rows[0]?.id ?? null,
      lastRowId: rows[rows.length - 1]?.id ?? null,
    },
  );
}

async function markJobCompletedStep(jobId, completionState) {
  const job = await getScrapeJob(jobId);

  if (!job) {
    throw new Error(`Scrape job ${jobId} was not found`);
  }

  const nextJob = await updateScrapeJob(jobId, {
    status: "completed",
    phase: "completed",
    stats: {
      ...(job.stats || {}),
      currentLeadCount: completionState.leadCount,
      settledAfterSeconds: completionState.settledAfterSeconds,
      leadScoreSummary: completionState.leadScoreSummary,
    },
    step_counts: {
      ...(job.stepCounts || {}),
      settle: {
        ...(job.stepCounts?.settle || {}),
        status: "completed",
        currentLeadCount: completionState.leadCount,
        settledAfterSeconds: completionState.settledAfterSeconds,
        finalizedBecause: completionState.finalizedBecause,
      },
      fetch: {
        ...(job.stepCounts?.fetch || {}),
        status: "completed",
        leadCount: completionState.leadCount,
        pagesFetched: completionState.pagesFetched,
      },
      enrichment: {
        ...(job.stepCounts?.enrichment || {}),
        ...completionState.enrichment,
        status: "completed",
        currentBatchLeads: [],
      },
      save: {
        ...(job.stepCounts?.save || {}),
        status: "completed",
        insertedCount: completionState.insertedCount,
        firstInsertedId: completionState.firstInsertedId,
        leadScoreSummary: completionState.leadScoreSummary,
      },
    },
  });
  await logJob(
    jobId,
    "info",
    "job_completed",
    "The scrape job completed and all lead rows were saved.",
    {
      leadCount: completionState.leadCount,
      pagesFetched: completionState.pagesFetched,
      settledAfterSeconds: completionState.settledAfterSeconds,
      finalizedBecause: completionState.finalizedBecause,
      enrichment: completionState.enrichment,
      insertedCount: completionState.insertedCount,
      firstInsertedId: completionState.firstInsertedId,
      leadScoreSummary: completionState.leadScoreSummary,
    },
  );

  return nextJob;
}

async function markJobFailedStep(jobId, message) {
  const job = await getScrapeJob(jobId);

  if (!job) {
    throw new Error(`Scrape job ${jobId} was not found`);
  }

  const failedJob = await updateScrapeJob(jobId, {
    status: "failed",
    phase: "failed",
    error_message: message,
    step_counts: normalizeStepCountsForFailure(job.stepCounts),
  });
  await logJob(
    jobId,
    "error",
    "job_failed",
    message,
    {
      status: failedJob.status,
      phase: failedJob.phase,
    },
  );

  return failedJob;
}

async function markJobCancelledStep(jobId) {
  const job = await getScrapeJob(jobId);

  if (!job) {
    throw new Error(`Scrape job ${jobId} was not found`);
  }

  const cancelledJob = await updateScrapeJob(jobId, {
    status: "cancelled",
    phase: "cancelled",
    error_message: null,
    webhook_status: "cancelled",
    step_counts: {
      ...(job.stepCounts || {}),
      webhook: {
        ...(job.stepCounts?.webhook || {}),
        status: "cancelled",
      },
    },
  });
  await logJob(
    jobId,
    "warn",
    "job_cancelled",
    "The scrape job was cancelled.",
    {
      status: cancelledJob.status,
      phase: cancelledJob.phase,
    },
  );

  return cancelledJob;
}

async function sendCompletionWebhookStep(jobId, payload) {
  const job = await getScrapeJob(jobId);

  if (!job) {
    throw new Error(`Scrape job ${jobId} was not found`);
  }

  if (!JOB_COMPLETE_WEBHOOK_URL) {
    await updateScrapeJob(jobId, {
      webhook_status: "skipped",
      step_counts: { ...(job.stepCounts || {}), webhook: { status: "skipped" } },
    });
    await logJob(
      jobId,
      "info",
      "webhook_skipped",
      "No completion webhook is set in this environment, so nothing was sent.",
    );
    return;
  }

  await updateScrapeJob(jobId, {
    webhook_status: "sending",
    step_counts: {
      ...(job.stepCounts || {}),
      webhook: {
        status: "sending",
      },
    },
  });
  await logJob(
    jobId,
    "info",
    "webhook_sending",
    "Sending the completion webhook after saving the final logs.",
    {
      destination: JOB_COMPLETE_WEBHOOK_URL,
      payloadSummary: compactObject({
        jobId: payload.jobId,
        status: payload.status,
        phase: payload.phase,
        listId: payload.listId,
      }),
    },
  );

  try {
    const response = await fetch(JOB_COMPLETE_WEBHOOK_URL, {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
      },
      body: JSON.stringify(payload),
    });

    await updateScrapeJob(jobId, {
      webhook_status: response.ok ? "completed" : "failed",
      webhook_response_status: response.status,
      webhook_delivered_at: new Date().toISOString(),
      step_counts: {
        ...(job.stepCounts || {}),
        webhook: {
          status: response.ok ? "completed" : "failed",
          responseStatus: response.status,
        },
      },
    });
    await logJob(
      jobId,
      response.ok ? "info" : "error",
      "webhook_completed",
      response.ok
        ? "The completion webhook was delivered successfully."
        : "The completion webhook returned a non-success status.",
      {
        destination: JOB_COMPLETE_WEBHOOK_URL,
        responseStatus: response.status,
      },
    );
  } catch (error) {
    await updateScrapeJob(jobId, {
      webhook_status: "failed",
      step_counts: {
        ...(job.stepCounts || {}),
        webhook: {
          status: "failed",
          error: error instanceof Error ? error.message : "Webhook delivery failed",
        },
      },
    });
    await logJob(
      jobId,
      "error",
      "webhook_failed",
      error instanceof Error ? error.message : "Webhook delivery failed",
      {
        destination: JOB_COMPLETE_WEBHOOK_URL,
        error: errorContext(error),
      },
    );
  }
}

function buildWebhookPayload(job) {
  const stepCounts = job.stepCounts || {};
  const enrichment = stepCounts.enrichment || {};
  const save = stepCounts.save || {};
  const settle = stepCounts.settle || {};
  const fetch = stepCounts.fetch || {};
  const leadScoreSummary = save.leadScoreSummary || job.stats?.leadScoreSummary || {};

  return {
    message:
      job.status === "completed"
        ? `Scrape job ${job.id} completed`
        : `Scrape job ${job.id} finished with status ${job.status}`,
    jobId: job.id,
    status: job.status,
    phase: job.phase,
    doNotFunnel: job.doNotFunnel,
    product: {
      id: job.productId,
      name: job.productName,
      color: job.productColor,
    },
    sender: {
      id: job.selectedAccountId,
      label: job.selectedAccountLabel,
    },
    listId: job.listId,
    listIds: Array.isArray(settle.lists)
      ? settle.lists.map((item) => item.listId).filter(Boolean)
      : job.listId
        ? [job.listId]
        : [],
    searchUrl: job.searchUrl,
    createdByEmail: job.createdByEmail,
    createdAt: job.createdAt,
    updatedAt: job.updatedAt,
    stats: job.stats || {},
    stepCounts: job.stepCounts || {},
    summary: {
      leadCount: fetch.leadCount || job.stats?.currentLeadCount || 0,
      rawLeadCount: fetch.rawLeadCount || job.stats?.currentLeadCount || 0,
      duplicateLeadCount: fetch.duplicateCount || 0,
      chunkCount: stepCounts.chunking?.actualChunks || 1,
      heyreachListCount: Array.isArray(settle.lists) ? settle.lists.length : job.listId ? 1 : 0,
      settlePollCount: settle.pollCount || 0,
      settledAfterSeconds: settle.settledAfterSeconds || job.stats?.settledAfterSeconds || 0,
      pagesFetched: fetch.pagesFetched || 0,
      enrichmentCompleted: enrichment.completed || 0,
      enrichmentSucceeded: enrichment.succeeded || 0,
      enrichmentFailed: enrichment.failed || 0,
      enrichmentSkipped: enrichment.skipped || 0,
      enrichmentReused: enrichment.reused || 0,
      alreadyHadCount: enrichment.alreadyHad || 0,
      savedRows: save.insertedCount || 0,
      premiumSavedRows: save.premiumInsertedCount || 0,
      nonPremiumSavedRows: save.nonPremiumInsertedCount || 0,
      scoredRows: leadScoreSummary.count || 0,
      leadScoreAverage: leadScoreSummary.average,
      leadScoreHighest: leadScoreSummary.max,
      leadScoreLowest: leadScoreSummary.min,
      leadTable:
        save.leadTable ||
        getLeadTableForProductColor(job.productColor, {
          doNotFunnel: job.doNotFunnel,
        }),
      leadTables:
        save.leadTables ||
        getLeadTablesForProductColor(job.productColor, {
          doNotFunnel: job.doNotFunnel,
        }),
    },
    leadScoreSummary,
    errorMessage: job.errorMessage || null,
  };
}

/** Fetches the profile of a failed lead again. Returns null if it failed again. */
async function recoverLeadColumns(jobId, lead, known) {
  const username = lead.linkedin_username;

  try {
    const columns =
      known.get(username)?.columns ||
      mapLinkedInEnrichment({
        rawPayload: await fetchLinkedInEnrichment(username),
        username,
      });
    const scored = scoreEnrichedLeadRow({ product_name: lead.product_name, ...columns });

    return { ...columns, lead_score: scored.lead_score };
  } catch (error) {
    await logJob(
      jobId,
      "error",
      "lead_reenrichment_failed",
      `Enrichment failed again for ${lead.full_name || username}.`,
      { leadId: lead.id, linkedinUsername: username, error: errorContext(error) },
    );
    return null;
  }
}

async function runFailedEnrichments(jobId) {
  const job = await loadJobOrThrow(jobId);
  const destination = { productColor: job.productColor, doNotFunnel: job.doNotFunnel };
  let result;

  try {
    await ensureJobNotCancelled(jobId);
    const rows = await loadSavedJobLeads(jobId, destination);
    const succeededKeys = new Set(
      rows
        .filter((row) => row.linkedin_enrichment_status === "success")
        .map((row) => savedLeadKey(row)),
    );
    const failedRows = rows.filter((row) => row.linkedin_enrichment_status === "failed");
    let recovered = 0;

    for (const batch of chunk(failedRows, ENRICHMENT_BATCH_SIZE)) {
      const current = await ensureJobNotCancelled(jobId);
      await updateScrapeJob(jobId, {
        phase: "re-enriching-leads",
        stats: { ...current.stats, reenrich: { ...current.stats.reenrich, status: "running" } },
      });
      const leads = [];

      for (const lead of batch) {
        if (succeededKeys.has(savedLeadKey(lead))) {
          // An interrupted run already stored the recovered copy.
          await deleteSavedLead(lead);
        } else {
          leads.push(lead);
        }
      }

      const known = await findKnownLeadsStep(jobId, {
        usernames: leads.map((lead) => lead.linkedin_username),
        productId: job.productId,
        ...destination,
        allowSkip: false,
      });
      const columns = await Promise.all(
        leads.map((lead) => recoverLeadColumns(jobId, lead, known)),
      );

      // One at a time: a lead that changes table takes the next free id.
      for (const [index, lead] of leads.entries()) {
        if (columns[index]) {
          await saveRecoveredEnrichment(lead, columns[index], destination);
          recovered += 1;
        }
      }
    }

    result = { status: "completed", attempted: failedRows.length, recovered };
  } catch (error) {
    result =
      error instanceof JobCancelledError
        ? { status: "cancelled" }
        : { status: "failed", error: error instanceof Error ? error.message : String(error) };
  }

  const totals = summarizeSavedLeads(
    await loadSavedJobLeads(jobId, destination),
    job.createdAt,
  );
  await finishReenrichment(job, result, {
    enrichment: { ...job.stepCounts.enrichment, ...totals.enrichment },
    save: {
      ...job.stepCounts.save,
      insertedCount: totals.save.insertedCount,
      premiumInsertedCount: totals.save.insertedCounts.premium,
      nonPremiumInsertedCount: totals.save.insertedCounts.nonPremium,
      firstInsertedId: totals.save.firstInsertedId,
      firstInsertedIds: totals.save.firstInsertedIds,
      leadScoreSummary: totals.save.leadScoreSummary,
    },
  });
  await logJob(
    jobId,
    result.status === "failed" ? "error" : "info",
    "reenrichment_finished",
    `Re-running failed enrichments ended with status ${result.status}.`,
    result,
  );

  return { jobId, ...result };
}

/**
 * Jobs for one product take turns from here on. Each checks who the product already
 * has, so running them together could save the same person twice.
 */
async function waitToSaveStep(jobId, job) {
  let waiting = false;

  return acquireLock(`save:${job.productId}:${job.productColor}:${job.doNotFunnel}`, {
    onWait: async () => {
      await ensureJobNotCancelled(jobId);

      if (!waiting) {
        waiting = true;
        await updateScrapeJob(jobId, { phase: "waiting-to-save" });
        await logJob(
          jobId,
          "info",
          "waiting_to_save",
          "Another job is saving leads for the same product, so this one waits to avoid duplicates.",
        );
      }
    },
  });
}

export async function runScrapeJob(jobId) {
  if (isReenrichmentPending(await loadJobStep(jobId))) {
    return runFailedEnrichments(jobId);
  }

  let endSaving = null;

  try {
    await ensureJobNotCancelled(jobId);
    const queuedJob = await loadJobStep(jobId);
    await logJob(
      jobId,
      "info",
      "job_execution_started",
      "The worker started executing the scrape job.",
      {
        productId: queuedJob.productId,
        productName: queuedJob.productName,
        productColor: queuedJob.productColor,
        doNotFunnel: queuedJob.doNotFunnel,
        searchUrl: queuedJob.searchUrl,
        createdByEmail: queuedJob.createdByEmail,
      },
    );
    const chunkPlan = await prepareChunkPlanStep(jobId, queuedJob);
    const chunks = chunkPlan.chunks;
    const lists = [];
    const allChunksStartedAt = Date.now();
    // A retried job starts with the lists it finished before it failed.
    const finishedLists = Number(queuedJob.stats?.retryCount || 0)
      ? queuedJob.stats?.chunkLists || []
      : [];
    let started = null;
    let settleState = null;

    for (let chunkIndex = 0; chunkIndex < chunks.length; chunkIndex += 1) {
      const chunkItem = chunks[chunkIndex];
      const finishedList = finishedLists.find((item) => item.chunkIndex === chunkIndex);

      if (finishedList) {
        lists.push(finishedList);
        started = {
          listId: finishedList.listId,
          selectedAccountId: finishedList.selectedAccountId,
        };
        settleState = finishedList;
        await logJob(
          jobId,
          "info",
          "heyreach_list_reused",
          "Reusing a Heyreach list this job finished before it was retried.",
          { listId: finishedList.listId, chunkIndex, chunkCount: chunks.length },
        );
        continue;
      }

      let completedList = null;
      let previousAccountId = null;

      for (let attempt = 1; attempt <= MAX_HEYREACH_ATTEMPTS; attempt += 1) {
        await ensureJobNotCancelled(jobId);

        if (queuedJob.chunkSalesNav) {
          await waitBeforeSalesNavChunk(jobId, {
            attempt,
            chunkIndex,
            chunkCount: chunks.length,
            completedLists: lists,
          });
        }

        if (attempt > 1) {
          await restartHeyreachStageStep(jobId, attempt, {
            chunkIndex,
            chunkCount: chunks.length,
            completedLists: lists,
          });
        }

        started = await startScrapeStep(jobId, attempt, previousAccountId, {
          chunkItem,
          chunkIndex,
          chunkCount: chunks.length,
          completedLists: lists,
        });
        previousAccountId = started.selectedAccountId;
        settleState = {
          pollCount: 0,
          finalizedBecause: null,
          currentLeadCount: 0,
          startedAt: Date.now(),
          attempt,
        };

        while (true) {
          await ensureJobNotCancelled(jobId);
          const observation = await fetchHeyreachListStatusStep(jobId, {
            token: started.token,
            orgUnitId: queuedJob.orgUnitId,
            listId: started.listId,
            settleState,
            chunkIndex,
            chunkCount: chunks.length,
            completedLists: lists,
          });
          settleState = {
            currentLeadCount: observation.count,
            pollCount: settleState.pollCount + 1,
            finalizedBecause: observation.finalizedBecause,
            startedAt: settleState.startedAt,
            attempt,
            snapshot: observation.snapshot,
          };

          if (observation.shouldFinalize) {
            break;
          }
          await sleepWithCancellation(jobId, HEYREACH_STATUS_POLL_INTERVAL_MS);
        }

        if (settleState.currentLeadCount > 0) {
          completedList = {
            listId: started.listId,
            searchUrl: chunkItem.url,
            chunkIndex,
            chunkNumber: chunkIndex + 1,
            expectedResults: chunkItem.total,
            leadCount: settleState.currentLeadCount,
            pollCount: settleState.pollCount,
            finalizedBecause: settleState.finalizedBecause,
            attempt,
            selectedAccountId: started.selectedAccountId,
          };
          break;
        }

        await logJob(
          jobId,
          "warn",
          "heyreach_attempt_finished_without_leads",
          "Heyreach finished without visible leads, so this chunk will retry.",
          { attempt, maxAttempts: MAX_HEYREACH_ATTEMPTS, chunkIndex, chunkCount: chunks.length },
        );

        if (attempt === MAX_HEYREACH_ATTEMPTS) {
          throw new Error(HEYREACH_STAGE_FAILED_MESSAGE);
        }
      }

      if (!completedList) {
        throw new Error(HEYREACH_STAGE_FAILED_MESSAGE);
      }
      lists.push(completedList);

      const current = await loadJobOrThrow(jobId);
      await updateScrapeJob(jobId, {
        stats: {
          ...(current.stats || {}),
          currentLeadCount: lists.reduce((sum, item) => sum + Number(item.leadCount || 0), 0),
          chunkLists: lists,
        },
        step_counts: {
          ...(current.stepCounts || {}),
          settle: {
            ...(current.stepCounts?.settle || {}),
            status: chunkIndex === chunks.length - 1 ? "completed" : "running",
            chunkCount: chunks.length,
            completedChunks: lists.length,
            lists,
          },
        },
      });
    }

    if (!started || !settleState || !lists.length) {
      throw new Error(HEYREACH_STAGE_FAILED_MESSAGE);
    }

    if (finishedLists.length === chunks.length) {
      // No scrape ran this time, so nothing else marks these steps as done.
      const current = await loadJobOrThrow(jobId);
      await updateScrapeJob(jobId, {
        step_counts: {
          ...current.stepCounts,
          scrape: { status: "completed", listId: started.listId },
          settle: {
            status: "completed",
            chunkCount: chunks.length,
            completedChunks: lists.length,
            lists,
          },
        },
      });
    }

    const settledAfterSeconds = Math.floor((Date.now() - allChunksStartedAt) / 1000);
    let collected = null;
    let leadCount = lists.reduce((sum, item) => sum + Number(item.leadCount || 0), 0);
    let pagesFetched = 0;

    if (queuedJob.chunkSalesNav) {
      collected = await collectChunkLeadsStep(jobId, lists);
      leadCount = collected.leads.length;
      pagesFetched = collected.pagesFetched;
    }

    await ensureJobNotCancelled(jobId);
    endSaving = await waitToSaveStep(jobId, queuedJob);
    const progress = await loadSavedProgress(queuedJob);
    const { productColor, leadTables } = await prepareLeadInsertStep(
      jobId,
      leadCount,
      progress,
    );
    const enrichment = {
      total: leadCount,
      completed: 0,
      ...progress.enrichment,
      alreadyHad: 0,
      batchSize: ENRICHMENT_BATCH_SIZE,
      batchWindow: ENRICHMENT_BATCH_WINDOW,
      totalBatches: Math.ceil(leadCount / ENRICHMENT_BATCH_SIZE),
      currentBatchLeads: [],
      recentFeed: [],
      batchesCompleted: 0,
    };
    const save = {
      productColor,
      doNotFunnel: queuedJob.doNotFunnel,
      leadTable: leadTables.premium,
      leadTables,
      ...progress.save,
    };
    if (queuedJob.chunkSalesNav) {
      await processCollectedLeadsStep({
        jobId,
        leads: collected.leads,
        queuedJob,
        started,
        enrichment,
        save,
        savedKeys: progress.savedKeys,
      });
    } else {
      pagesFetched = await processLeadPagesStep({
        jobId,
        listId: started.listId,
        startPageIndex: 0,
        endPageIndexExclusive: leadCount ? Math.ceil(leadCount / LEAD_PAGE_SIZE) : 0,
        queuedJob,
        started,
        enrichment,
        save,
        savedKeys: progress.savedKeys,
      });
    }

    const completedJob = await markJobCompletedStep(jobId, {
      leadCount,
      pagesFetched,
      settledAfterSeconds,
      finalizedBecause: queuedJob.chunkSalesNav
        ? "all_chunks_completed"
        : settleState.finalizedBecause,
      enrichment,
      insertedCount: save.insertedCount,
      firstInsertedId: save.firstInsertedId,
      leadScoreSummary: save.leadScoreSummary,
    });
    await logJob(
      jobId,
      "info",
      "job_final_logs_saved",
      "Saved the final job logs and status; the webhook will be sent next.",
      {
        leadCount,
        insertedCount: save.insertedCount,
      },
    );
    await sendCompletionWebhookStep(jobId, buildWebhookPayload(completedJob));

    return {
      jobId,
      status: "completed",
      leadCount,
      insertedCount: save.insertedCount,
    };
  } catch (error) {
    const message =
      error instanceof Error ? error.message : "Scrape job failed";
    let currentJob = null;

    try {
      currentJob = await loadJobStep(jobId);
    } catch {
      currentJob = null;
    }

    if (currentJob?.status === "cancelled" || error instanceof JobCancelledError) {
      await markJobCancelledStep(jobId);
      throw error;
    }

    const failedJob = await markJobFailedStep(jobId, message);
    await logJob(
      jobId,
      "error",
      "job_failure_finalized",
      "Saved the final failure log and status; the webhook will be sent next.",
      {
        error: errorContext(error),
      },
    );
    await sendCompletionWebhookStep(jobId, buildWebhookPayload(failedJob));
    throw error;
  } finally {
    endSaving?.();
    release(jobId);
  }
}
