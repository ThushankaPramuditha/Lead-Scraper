import {
  buildLinkedInEnrichmentFailure,
  extractLinkedInUsername,
  fetchLinkedInEnrichment,
  mapLinkedInEnrichment,
} from "../lib/linkedin-enrichment.js";
import {
  buildFollowerLeadBaseRow,
  ensureFollowerLeadTableSupportsEnrichment,
  getFollowerLeadTable,
  loadSavedFollowerJobLeads,
  insertFollowerLeadRows,
} from "../lib/follower-data.js";
import { savedLeadKey } from "../lib/data.js";
import { findKnownLeads, leadReuseDays } from "../lib/lead-reuse.js";
import {
  getFollowerScrapeJob,
  updateFollowerScrapeJob,
} from "../lib/follower-jobs.js";
import { canSkipPositionSetup, positionNeedsRevert } from "../lib/follower-position.js";
import {
  chooseAccount,
  createScrape,
  ensureAccessToken,
  extractListId,
  fetchAllLeads,
  fetchLinkedInUserListStatus,
  loadValidAccounts,
} from "../lib/heyreach.js";
import {
  POSITION_HEADLINE,
  POSITION_TITLE,
  addCurrentPosition,
  deleteAddedPosition,
  positionStartDate,
} from "../lib/gologin-position.js";
import { acquireLock, withGoLoginBrowser } from "../lib/job-slots.js";
import { captureGoLoginSalesNavSession } from "../lib/gologin-salesnav.js";
import {
  DEFAULT_SALESNAV_CHUNK_LIMIT,
  chunkSalesNavigatorSearch,
} from "../lib/salesnav-chunker.js";
import {
  SALESNAV_CHUNK_COOLDOWN_MS,
  shouldPaceSalesNavChunk,
} from "../lib/salesnav-pacing.js";
import { appendJobLog, appendJobLogs, errorContext } from "../lib/job-logs.js";
import { optionalEnv } from "../lib/env.js";

const ENRICHMENT_BATCH_SIZE = 20;
const ENRICHMENT_BATCH_WINDOW = "12s";
const ENRICHMENT_SAVE_CHECKPOINT_SIZE = 25;
const UNENRICHED_SAVE_BATCH_SIZE = 500;
const KNOWN_LEAD_LOOKUP_SIZE = 50; // Usernames travel in the request address.
const MAX_HEYREACH_ATTEMPTS = 3;
const HEYREACH_STATUS_POLL_INTERVAL_MS = 10000;
const CONFIGURED_SALESNAV_CHUNK_LIMIT = Number(
  optionalEnv("FOLLOWER_SALESNAV_CHUNK_LIMIT", String(DEFAULT_SALESNAV_CHUNK_LIMIT)),
);
const SALESNAV_CHUNK_LIMIT =
  Number.isFinite(CONFIGURED_SALESNAV_CHUNK_LIMIT) && CONFIGURED_SALESNAV_CHUNK_LIMIT > 0
    ? Math.floor(CONFIGURED_SALESNAV_CHUNK_LIMIT)
    : DEFAULT_SALESNAV_CHUNK_LIMIT;
const JOB_COMPLETE_WEBHOOK_URL = optionalEnv(
  "FOLLOWER_JOB_COMPLETE_WEBHOOK_URL",
  optionalEnv("JOB_COMPLETE_WEBHOOK_URL"),
);
const HEYREACH_STAGE_FAILED_MESSAGE = "Failed in Heyreach Stage";
const CANCEL_POLL_INTERVAL_MS = 500;

class FollowerJobCancelledError extends Error {
  constructor(jobId) {
    super(`Follower scrape job ${jobId} was cancelled`);
    this.name = "JobCancelledError";
  }
}

export function buildFollowerListName(companyName, chunkIndex = null, chunkCount = null) {
  const base = `Follower Scraping - ${String(companyName || "Unknown Company").trim()}`;

  return Number.isInteger(chunkIndex) && Number.isInteger(chunkCount) && chunkCount > 1
    ? `${base} - ${chunkIndex + 1} of ${chunkCount}`
    : base;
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

async function logJob(jobId, level, event, message, context = {}, source = "follower-worker") {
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

  ["position", "chunking", "scrape", "settle", "fetch", "enrichment", "save"].forEach((key) => {
    const current = next[key] || {};

    if (
      current.status === "completed" ||
      current.status === "failed" ||
      current.status === "skipped"
    ) {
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

async function loadJobOrThrow(jobId) {
  const job = await getFollowerScrapeJob(jobId);

  if (!job) {
    throw new Error(`Follower scrape job ${jobId} was not found`);
  }

  return job;
}

async function ensureJobNotCancelled(jobId) {
  const job = await loadJobOrThrow(jobId);

  if (job.status === "cancelled") {
    throw new FollowerJobCancelledError(jobId);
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

async function waitBeforeSalesNavChunk(
  jobId,
  { attempt, chunkIndex, chunkCount, completedLists },
) {
  const shouldWait = shouldPaceSalesNavChunk({ attempt, chunkIndex });

  if (!shouldWait) {
    return;
  }

  const startedAtMs = Date.now();
  const startedAt = new Date(startedAtMs).toISOString();
  const readyAt = new Date(startedAtMs + SALESNAV_CHUNK_COOLDOWN_MS).toISOString();
  const reason = attempt > 1 ? "retry" : "between_chunks";
  const job = await loadJobOrThrow(jobId);
  const cooldown = {
    status: "running",
    reason,
    durationMs: SALESNAV_CHUNK_COOLDOWN_MS,
    startedAt,
    readyAt,
    beforeChunkIndex: chunkIndex,
    beforeChunkNumber: chunkIndex + 1,
    chunkCount,
    attempt,
  };

  await updateFollowerScrapeJob(jobId, {
    phase: "chunk-cooldown",
    stats: {
      ...(job.stats || {}),
      chunkCooldown: cooldown,
      chunkLists: completedLists,
    },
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
    {
      ...cooldown,
      completedChunks: completedLists.length,
    },
  );

  // A long cooldown should not hammer Supabase just to check for cancellation.
  // Fifteen-second checks still make Stop responsive while keeping the wait cheap.
  await sleepWithCancellation(jobId, SALESNAV_CHUNK_COOLDOWN_MS, {
    cancellationPollIntervalMs: 15000,
  });

  const current = await loadJobOrThrow(jobId);
  const completedAt = new Date().toISOString();
  const completedCooldown = {
    ...cooldown,
    status: "completed",
    completedAt,
  };
  await updateFollowerScrapeJob(jobId, {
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
  await logJob(
    jobId,
    "info",
    "salesnav_chunk_cooldown_completed",
    `The 15-minute cooldown finished; chunk ${chunkIndex + 1} of ${chunkCount} may now start.`,
    {
      ...completedCooldown,
      completedChunks: completedLists.length,
    },
  );
}

/**
 * Step 1: put the fixed current position on the LinkedIn profile behind the
 * chosen GoLogin profile, so the account looks right before the scrape runs.
 * A failure here fails the job — scraping an unprepared profile is not useful.
 */
async function preparePositionStep(jobId, job, { addPosition = addCurrentPosition } = {}) {
  const goLoginProfile = job.goLoginProfile;
  const start = positionStartDate();

  if (!goLoginProfile?.id) {
    throw new Error(
      "This job has no GoLogin profile, so the LinkedIn position could not be prepared",
    );
  }

  await updateFollowerScrapeJob(jobId, {
    phase: "preparing-linkedin-profile",
    step_counts: {
      ...(job.stepCounts || {}),
      position: {
        status: "running",
        goLoginProfileId: goLoginProfile.id,
        goLoginProfileName: goLoginProfile.name || null,
        title: POSITION_TITLE,
        headline: POSITION_HEADLINE,
        startYear: start.year,
        startMonth: start.month,
        companyName: job.companyName,
        companyUrn: job.companyUrn,
      },
      // An earlier attempt may have been reverted; this position is a new one.
      cleanup: { status: "pending" },
    },
  });
  await logJob(
    jobId,
    "info",
    "position_setup_started",
    "Preparing the LinkedIn profile with the fixed current position.",
    {
      goLoginProfileId: goLoginProfile.id,
      goLoginProfileName: goLoginProfile.name || null,
      companyName: job.companyName,
      companyUrn: job.companyUrn,
      title: POSITION_TITLE,
      headline: POSITION_HEADLINE,
      start,
    },
  );

  let result;

  try {
    result = await withGoLoginBrowser(() => addPosition({
      goLoginProfileId: goLoginProfile.id,
      companyId: job.companyUrn,
      companyName: job.companyName,
      submit: true,
      onProgress: async ({ event, ...detail }) => {
        await logJob(
          jobId,
          "info",
          `position_${event}`,
          `LinkedIn profile preparation: ${event.replaceAll("_", " ")}.`,
          detail,
        );
      },
    }), { onWait: () => ensureJobNotCancelled(jobId) });
  } catch (error) {
    const message =
      error instanceof Error ? error.message : "Failed to prepare the LinkedIn profile";
    const current = await loadJobOrThrow(jobId);

    await updateFollowerScrapeJob(jobId, {
      step_counts: {
        ...(current.stepCounts || {}),
        position: {
          ...(current.stepCounts?.position || {}),
          status: "failed",
          error: message,
        },
      },
    });
    await logJob(jobId, "error", "position_setup_failed", message, {
      goLoginProfileId: goLoginProfile.id,
      error: errorContext(error),
    });

    throw new Error(`Failed in profile setup stage: ${message}`);
  }

  const current = await loadJobOrThrow(jobId);

  await updateFollowerScrapeJob(jobId, {
    stats: {
      ...(current.stats || {}),
      linkedinProfile: {
        vanityName: result.vanityName,
        profileId: result.linkedinProfileId,
      },
    },
    step_counts: {
      ...(current.stepCounts || {}),
      position: {
        ...(current.stepCounts?.position || {}),
        status: "completed",
        vanityName: result.vanityName,
        linkedinProfileId: result.linkedinProfileId,
        responseStatus: result.responseStatus ?? null,
        // Needed to revert the profile once the job ends.
        positionId: result.positionId,
        positionIdSource: result.positionIdSource,
        positionIndex: result.positionIndex,
        isPrimaryPosition: result.isPrimaryPosition,
      },
    },
  });
  await logJob(
    jobId,
    "info",
    "position_setup_completed",
    "The LinkedIn profile is prepared; starting the Heyreach scrape next.",
    {
      vanityName: result.vanityName,
      linkedinProfileId: result.linkedinProfileId,
      companyName: result.companyName,
      orgId: result.orgId,
      title: result.title,
      responseStatus: result.responseStatus ?? null,
      positionId: result.positionId,
      positionIdSource: result.positionIdSource,
      responsePreview: result.responsePreview ?? null,
    },
  );

  if (!result.positionId) {
    await logJob(
      jobId,
      "warn",
      "position_id_unresolved",
      "Could not identify the position that was just added, so this job will not be able to remove it afterwards.",
      {
        positionIdSource: result.positionIdSource,
        positionIdsBefore: result.positionIdsBefore,
        positionIdsAfter: result.positionIdsAfter,
      },
    );
  }

  return result;
}

async function prepareChunkPlanStep(jobId, job) {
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

  await updateFollowerScrapeJob(jobId, {
    phase: "chunking-search",
    step_counts: {
      ...(job.stepCounts || {}),
      chunking: {
        status: "running",
        chunkLimit: SALESNAV_CHUNK_LIMIT,
      },
    },
  });
  await logJob(
    jobId,
    "info",
    "salesnav_chunking_started",
    "Inspecting the Sales Navigator result count and creating verified chunks when needed.",
    {
      chunkLimit: SALESNAV_CHUNK_LIMIT,
      goLoginProfileId: job.goLoginProfile?.id || null,
      searchUrl: job.searchUrl,
    },
  );

  try {
    const expectedPrimaryPositionId = job.stepCounts?.position?.positionId;

    if (!expectedPrimaryPositionId) {
      throw new Error(
        "The selected company position could not be identified, so the worker cannot verify that Sales Navigator is targeting the right company",
      );
    }

    const session = await withGoLoginBrowser(() => captureGoLoginSalesNavSession({
      goLoginProfileId: job.goLoginProfile?.id,
      searchUrl: job.searchUrl,
      expectedPrimaryPositionId,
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
    const completedAt = new Date().toISOString();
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
      completedAt,
    };
    const current = await loadJobOrThrow(jobId);

    await updateFollowerScrapeJob(jobId, {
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
        : "The Sales Navigator search is within the chunk limit; no split was needed.",
      {
        rootTotal: manifest.rootTotal,
        chunkLimit: manifest.chunkLimit,
        theoreticalMinimum: manifest.theoreticalMinimum,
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

    await updateFollowerScrapeJob(jobId, {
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
    throw new Error(`Failed in Sales Navigator chunking stage: ${message}`, {
      cause: error,
    });
  }
}

async function startScrapeStep(
  jobId,
  { attempt, chunkItem, chunkIndex, chunkCount, token, selectedAccount, completedLists },
) {
  const job = await loadJobOrThrow(jobId);
  const listName = buildFollowerListName(job.companyName, chunkIndex, chunkCount);
  const scrapeResponse = await createScrape({
    token,
    linkedinAccountId: selectedAccount.id,
    searchUrl: chunkItem.url,
    listName,
    orgUnitId: job.orgUnitId,
  });
  const listId = extractListId(scrapeResponse);

  if (!listId) {
    throw new Error(
      `Heyreach did not return a list id for chunk ${chunkIndex + 1} of ${chunkCount}`,
    );
  }

  await updateFollowerScrapeJob(jobId, {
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
      listName,
      chunkLists: completedLists,
    },
    step_counts: {
      ...(job.stepCounts || {}),
      scrape: {
        status: "completed",
        cooldown: job.stepCounts?.scrape?.cooldown || null,
        attempt,
        maxAttempts: MAX_HEYREACH_ATTEMPTS,
        selectedAccountId: String(selectedAccount.id),
        selectedAccountLabel: selectedAccount.label,
        listId,
        listName,
        chunkIndex,
        chunkNumber: chunkIndex + 1,
        chunkCount,
        chunkUrl: chunkItem.url,
        expectedResults: chunkItem.total,
        completedChunks: completedLists.length,
        lists: completedLists,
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
    "Started a Heyreach follower scrape attempt.",
    {
      attempt,
      maxAttempts: MAX_HEYREACH_ATTEMPTS,
      selectedAccountId: String(selectedAccount.id),
      selectedAccountLabel: selectedAccount.label,
      listId,
      listName,
      chunkIndex,
      chunkNumber: chunkIndex + 1,
      chunkCount,
      expectedResults: chunkItem.total,
      companyName: job.companyName,
      companyUrn: job.companyUrn,
    },
  );

  return {
    listId,
    token,
    selectedAccountId: String(selectedAccount.id),
    selectedAccountLabel: selectedAccount.label,
    chunkIndex,
    chunkUrl: chunkItem.url,
    expectedResults: chunkItem.total,
  };
}

async function restartHeyreachStageStep(
  jobId,
  { attempt, chunkIndex, chunkCount, completedLists },
) {
  const job = await loadJobOrThrow(jobId);

  await updateFollowerScrapeJob(jobId, {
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
        cooldown: job.stepCounts?.scrape?.cooldown || null,
        attempt,
        maxAttempts: MAX_HEYREACH_ATTEMPTS,
        chunkIndex,
        chunkNumber: chunkIndex + 1,
        chunkCount,
        completedChunks: completedLists.length,
        lists: completedLists,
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
      chunkIndex,
      chunkNumber: chunkIndex + 1,
      chunkCount,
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
    chunkIndex,
    chunkCount,
    completedLists,
  },
) {
  const job = await loadJobOrThrow(jobId);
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
  const aggregateLeadCount =
    completedLists.reduce((sum, item) => sum + Number(item.leadCount || 0), 0) + count;

  await updateFollowerScrapeJob(jobId, {
    phase: "waiting-for-leads",
    stats: {
      ...(job.stats || {}),
      currentLeadCount: aggregateLeadCount,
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
        // Overall settling is marked completed only after the worker validates
        // this chunk, records it in the list manifest, and finishes every chunk.
        status: "running",
        pollCount: currentPollCount,
        currentLeadCount: aggregateLeadCount,
        currentChunkLeadCount: count,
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
      ? "Heyreach reports the follower list progress is complete."
      : "Heyreach still reports the follower list as running or not visible yet.",
    {
      listId,
      pollCount: currentPollCount,
      attempt: settleState.attempt,
      count,
      elapsedSeconds,
      heyreachStatus: snapshot.status,
      listFound: snapshot.found,
      currentResults: snapshot.currentResults,
      totalResults: snapshot.totalResults,
      remainingResults: snapshot.remainingResults,
      heyreachReportsComplete: snapshot.heyreachReportsComplete,
      failedMessage: snapshot.failedMessage,
      shouldFinalize,
      finalizedBecause,
      chunkIndex,
      chunkNumber: chunkIndex + 1,
      chunkCount,
      aggregateLeadCount,
    },
  );

  return {
    count,
    shouldFinalize,
    finalizedBecause,
    snapshot,
    aggregateLeadCount,
  };
}

async function prepareLeadInsertStep(jobId, finalLeadCount) {
  const job = await loadJobOrThrow(jobId);
  const doNotFunnel = job.doNotFunnel;
  const skipEnrichment = job.skipEnrichment === true;
  const leadTable = getFollowerLeadTable({ doNotFunnel });

  if (!skipEnrichment) {
    await ensureFollowerLeadTableSupportsEnrichment({ doNotFunnel });
  }

  await updateFollowerScrapeJob(jobId, {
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
        status: skipEnrichment ? "skipped" : "running",
        reason: skipEnrichment ? "user_requested" : null,
        total: finalLeadCount,
        completed: 0,
        succeeded: 0,
        failed: 0,
        skipped: skipEnrichment ? finalLeadCount : 0,
        batchSize: ENRICHMENT_BATCH_SIZE,
        batchWindow: ENRICHMENT_BATCH_WINDOW,
        totalBatches: Math.ceil(finalLeadCount / ENRICHMENT_BATCH_SIZE),
        currentBatchLeads: [],
        recentFeed: [],
      },
      save: {
        ...(job.stepCounts?.save || {}),
        status: "running",
        doNotFunnel,
        leadTable,
        insertedCount: 0,
        firstInsertedId: null,
      },
    },
  });
  await logJob(
    jobId,
    "info",
    "lead_insert_prepared",
    skipEnrichment
      ? "Prepared the follower lead insert without RapidAPI enrichment."
      : "Prepared the follower lead insert and enrichment pipeline.",
    {
      finalLeadCount,
      doNotFunnel,
      leadTable,
      skipEnrichment,
      enrichmentBatchSize: ENRICHMENT_BATCH_SIZE,
      enrichmentSaveCheckpointSize: ENRICHMENT_SAVE_CHECKPOINT_SIZE,
    },
  );

  return { doNotFunnel, leadTable, skipEnrichment };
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
      return `url:${url.hostname.toLocaleLowerCase()}${url.pathname.replace(/\/$/, "").toLocaleLowerCase()}`;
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
    const response = await fetchAllLeads({
      listId: list.listId,
      limit: 1000,
    });
    rawLeadCount += response.items.length;
    pagesFetched += response.pagesFetched || 0;

    for (let leadIndex = 0; leadIndex < response.items.length; leadIndex += 1) {
      const lead = response.items[leadIndex];
      const identity = normalizedLeadIdentity(
        lead,
        `anonymous:${list.listId}:${leadIndex}`,
      );

      if (seen.has(identity)) {
        continue;
      }
      seen.add(identity);
      leads.push({ lead, searchUrl: list.searchUrl });
    }

    const job = await loadJobOrThrow(jobId);
    await updateFollowerScrapeJob(jobId, {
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

async function markEnrichmentBatchStartStep(jobId, enrichmentState) {
  const job = await loadJobOrThrow(jobId);

  await updateFollowerScrapeJob(jobId, {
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
    "Started enriching a batch of follower leads.",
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

/** A failed lookup must not stop a scrape; it only means paying for a profile again. */
async function findKnownFollowers(job, leads, options = {}) {
  const known = new Map();

  try {
    for (const group of chunk(leads, KNOWN_LEAD_LOOKUP_SIZE)) {
      const found = await findKnownLeads({
        usernames: group.map(({ lead }) => extractLinkedInUsername(lead.profileUrl || "")),
        company: { urn: job.companyUrn, name: job.companyName },
        doNotFunnel: job.doNotFunnel,
        ...options,
      });
      found.forEach((value, username) => known.set(username, value));
    }
  } catch (error) {
    await logJob(
      job.id,
      "warn",
      "known_lead_lookup_failed",
      "Could not check for leads that are already saved, so this batch is treated as new.",
      { error: errorContext(error) },
    );
  }

  return ({ lead }) => known.get(extractLinkedInUsername(lead.profileUrl || "")) || null;
}

/** What a retried job saved before it stopped, so nobody is paid for or saved twice. */
async function loadSavedProgress(job) {
  const rows = Number(job.stats?.retryCount || 0)
    ? await loadSavedFollowerJobLeads(job.id, { doNotFunnel: job.doNotFunnel })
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

  const count = (status) =>
    rows.filter((row) => row.linkedin_enrichment_status === status).length;

  return {
    savedKeys: new Set(rows.map((row) => savedLeadKey(row))),
    insertedCount: rows.length,
    firstInsertedId: rows[0]?.id ?? null,
    succeeded: count("success"),
    failed: count("failed"),
    skipped: count("skipped"),
  };
}

async function enrichLeadRecord(jobContext, leadContext, reusedColumns = null) {
  const leadName =
    [leadContext.lead.firstName, leadContext.lead.lastName]
      .filter(Boolean)
      .join(" ")
      .trim() || "Unknown";
  const linkedinUsername = extractLinkedInUsername(leadContext.lead.profileUrl || "");
  const baseRow = buildFollowerLeadBaseRow({
    lead: leadContext.lead,
    company: jobContext.company,
    searchUrl: leadContext.searchUrl || jobContext.searchUrl,
    id: leadContext.rowId,
    batch: jobContext.jobId,
    senderId: jobContext.selectedAccountId,
  });

  if (!linkedinUsername) {
    const enrichmentColumns = buildLinkedInEnrichmentFailure({
      username: null,
      errorMessage: "Could not extract LinkedIn username from the scraped profile URL",
      status: "skipped",
    });

    return {
      index: leadContext.index,
      row: { ...baseRow, ...enrichmentColumns },
      progressEntry: {
        leadName,
        linkedinUsername: "",
        status: "skipped",
        error: enrichmentColumns.linkedin_enrichment_error,
      },
      counts: { succeeded: 0, failed: 0, skipped: 1 },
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
      row: { ...baseRow, ...enrichmentColumns },
      progressEntry: {
        leadName,
        linkedinUsername,
        status: "success",
        error: null,
      },
      counts: { succeeded: 1, failed: 0, skipped: 0 },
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
      row: { ...baseRow, ...enrichmentColumns },
      progressEntry: {
        leadName,
        linkedinUsername,
        status: "failed",
        error: enrichmentColumns.linkedin_enrichment_error,
      },
      counts: { succeeded: 0, failed: 1, skipped: 0 },
    };
  }
}

async function enrichLeadBatchStep(jobContext, allContexts) {
  const knownOf = await findKnownFollowers(jobContext.job, allContexts);
  const batchContexts = allContexts.filter(
    (leadContext) => knownOf(leadContext)?.action !== "skip",
  );
  const reusedColumnsOf = (leadContext) => knownOf(leadContext)?.columns || null;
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
    { succeeded: 0, failed: 0, skipped: 0 },
  );
  totals.reused = batchContexts.filter(reusedColumnsOf).length;
  totals.alreadyHad = allContexts.length - batchContexts.length;
  await appendJobLogs(
    jobContext.jobId,
    progressEntries.map((entry, index) => ({
      source: "follower-worker",
      level:
        entry.status === "failed" ? "error" : entry.status === "skipped" ? "warn" : "info",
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
    "Finished enriching a batch of follower leads.",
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

async function saveLeadBatchStep(jobId, unsavedRows, saveState) {
  const rows = await insertFollowerLeadRows(unsavedRows, {
    doNotFunnel: saveState.doNotFunnel,
  });
  saveState.insertedCount += rows.length;
  saveState.firstInsertedId ??= rows[0].id;
  const job = await loadJobOrThrow(jobId);

  await updateFollowerScrapeJob(jobId, {
    phase: "saving-leads",
    step_counts: {
      ...(job.stepCounts || {}),
      save: {
        status: "running",
        doNotFunnel: saveState.doNotFunnel,
        leadTable: saveState.leadTable,
        insertedCount: saveState.insertedCount,
        firstInsertedId: saveState.firstInsertedId,
      },
    },
  });
  await logJob(
    jobId,
    "info",
    "lead_rows_saved",
    saveState.skipEnrichment
      ? "Saved a checkpoint batch of scraped follower leads to Supabase without enrichment."
      : "Saved a checkpoint batch of enriched follower leads to Supabase.",
    {
      savedRowCount: rows.length,
      insertedCount: saveState.insertedCount,
      firstInsertedId: saveState.firstInsertedId,
      doNotFunnel: saveState.doNotFunnel,
      leadTable: saveState.leadTable,
      skipEnrichment: saveState.skipEnrichment === true,
      firstRowId: rows[0]?.id ?? null,
      lastRowId: rows[rows.length - 1]?.id ?? null,
    },
  );
}

export function buildUnenrichedFollowerLeadRow({
  item,
  queuedJob,
  selectedAccountId,
  rowId,
}) {
  return {
    ...buildFollowerLeadBaseRow({
      lead: item.lead,
      company: {
        companyName: queuedJob.companyName,
        companyUrn: queuedJob.companyUrn,
      },
      searchUrl: item.searchUrl || queuedJob.searchUrl,
      id: rowId,
      batch: queuedJob.id,
      senderId: selectedAccountId,
    }),
    linkedin_username: extractLinkedInUsername(item.lead.profileUrl || ""),
    linkedin_enrichment_status: "skipped",
    linkedin_enrichment_error: null,
    linkedin_enriched_at: null,
  };
}

async function saveLeadsWithoutEnrichmentStep({
  jobId,
  leads,
  queuedJob,
  started,
  enrichment,
  save,
}) {
  const saveBatches = chunk(leads, UNENRICHED_SAVE_BATCH_SIZE);

  await logJob(
    jobId,
    "info",
    "enrichment_skipped",
    "RapidAPI enrichment was skipped for this follower scrape at the user's request.",
    { leadCount: leads.length },
  );

  for (const batchLeads of saveBatches) {
    await ensureJobNotCancelled(jobId);
    // Nothing is paid here, but the company should still get each person only once.
    const knownOf = leadReuseDays()
      ? await findKnownFollowers(queuedJob, batchLeads, { onlyNewLeads: true, allowReuse: false })
      : () => null;
    const newLeads = batchLeads.filter((item) => knownOf(item)?.action !== "skip");
    const rowsToSave = newLeads.map((item) =>
      buildUnenrichedFollowerLeadRow({
        item,
        queuedJob,
        selectedAccountId: started.selectedAccountId,
      }),
    );

    enrichment.completed += batchLeads.length;
    enrichment.skipped += rowsToSave.length;
    enrichment.alreadyHad += batchLeads.length - rowsToSave.length;
    enrichment.batchesCompleted += 1;

    if (rowsToSave.length) {
      await saveLeadBatchStep(jobId, rowsToSave, save);
    }
  }
}

async function processLeadsStep({
  jobId,
  leads,
  queuedJob,
  started,
  enrichment,
  save,
}) {
  if (save.skipEnrichment) {
    await saveLeadsWithoutEnrichmentStep({
      jobId,
      leads,
      queuedJob,
      started,
      enrichment,
      save,
    });
    return;
  }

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
        job: queuedJob,
        company: {
          companyName: queuedJob.companyName,
          companyUrn: queuedJob.companyUrn,
        },
        searchUrl: queuedJob.searchUrl,
        selectedAccountId: started.selectedAccountId,
      },
      batchContexts,
    );

    batchResult.rows.forEach((row) => {
      pendingRows.push(row);
    });
    enrichment.completed += batchLeads.length;
    batchResult.progressEntries.forEach((progressEntry) => {
      enrichment.recentFeed = buildRecentFeed(enrichment.recentFeed, progressEntry);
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

    if (shouldFlushRows && pendingRows.length) {
      const rowsToSave = sortRowsById(pendingRows.splice(0));
      await ensureJobNotCancelled(jobId);
      await saveLeadBatchStep(jobId, rowsToSave, save);
    }
  }
}

/**
 * Final step: put the profile back the way it was by deleting the position the
 * job added. Only runs once the scrape, enrichment and save have all succeeded.
 *
 * Best effort by design — the leads are already saved at this point, so a
 * failure here is logged and surfaced but does not fail the job. It also
 * refuses to act without a position id captured at add time, so it can never
 * delete a position belonging to the account holder.
 */
export async function cleanupPositionStep(
  jobId,
  job,
  { removePosition = deleteAddedPosition } = {},
) {
  if (job.stepCounts?.cleanup?.status === "completed") {
    return { skipped: true, reason: "already_reverted" };
  }

  const positionStep = job.stepCounts?.position || {};
  const positionId = positionStep.positionId;
  const goLoginProfileId = job.goLoginProfile?.id;

  async function markCleanup(patch, level, event, message, context = {}) {
    const current = await loadJobOrThrow(jobId);

    await updateFollowerScrapeJob(jobId, {
      step_counts: {
        ...(current.stepCounts || {}),
        cleanup: {
          ...(current.stepCounts?.cleanup || {}),
          positionId: positionId || null,
          ...patch,
        },
      },
    });
    await logJob(jobId, level, event, message, context);
  }

  // A company changed by hand through the Change Company button is deliberate
  // and permanent — never revert it.
  if (positionStep.manual === true) {
    await markCleanup(
      { status: "skipped", reason: "manual_company_change" },
      "info",
      "position_cleanup_skipped",
      "The company was changed manually before this job, so it is being kept rather than reverted.",
      { positionId: positionId || null, goLoginProfileId: goLoginProfileId || null },
    );

    return { skipped: true, reason: "manual_company_change" };
  }

  if (!positionId || !goLoginProfileId) {
    await markCleanup(
      { status: "skipped", reason: "no_position_id" },
      "warn",
      "position_cleanup_skipped",
      "Skipping profile revert because no position id was recorded for this job.",
      {
        positionIdSource: positionStep.positionIdSource || null,
        goLoginProfileId: goLoginProfileId || null,
      },
    );

    return { skipped: true };
  }

  await markCleanup(
    { status: "running" },
    "info",
    "position_cleanup_started",
    "Removing the position that was added at the start of this job.",
    { positionId, goLoginProfileId },
  );

  try {
    const result = await withGoLoginBrowser(() => removePosition({
      goLoginProfileId,
      positionId,
      companyId: job.companyUrn,
      companyName: job.companyName,
      start: {
        year: positionStep.startYear,
        month: positionStep.startMonth,
        day: 0,
      },
      onProgress: async ({ event, ...detail }) => {
        await logJob(
          jobId,
          "info",
          `position_cleanup_${event}`,
          `Profile revert: ${event.replaceAll("_", " ")}.`,
          detail,
        );
      },
    }));

    if (result.skipped) {
      await markCleanup(
        { status: "completed", reason: result.reason, alreadyAbsent: true },
        "info",
        "position_cleanup_completed",
        "The position was already gone, so nothing needed removing.",
        { positionId, reason: result.reason },
      );

      return result;
    }

    await markCleanup(
      {
        status: "completed",
        verified: result.verified,
        responseStatus: result.responseStatus ?? null,
      },
      "info",
      "position_cleanup_completed",
      "The added position was removed and the profile is back to normal.",
      {
        positionId,
        vanityName: result.vanityName,
        responseStatus: result.responseStatus ?? null,
        verified: result.verified,
      },
    );

    return result;
  } catch (error) {
    const message =
      error instanceof Error ? error.message : "Failed to remove the added position";

    await markCleanup(
      { status: "failed", error: message },
      "error",
      "position_cleanup_failed",
      message,
      { positionId, goLoginProfileId, error: errorContext(error) },
    );

    // Deliberately swallowed: this must not change how the job itself ended.
    return { failed: true, error: message };
  }
}

/** Puts the profile back after a run that did not finish. Never throws. */
async function revertAfterUnfinishedRun(jobId, options) {
  try {
    const job = await loadJobOrThrow(jobId);

    if (positionNeedsRevert(job.stepCounts)) {
      await cleanupPositionStep(jobId, job, options);
    }
  } catch (error) {
    console.error(
      `[worker] Could not revert the LinkedIn profile of job ${jobId}: ${
        error instanceof Error ? error.message : error
      }`,
    );
  }
}

async function markJobCompletedStep(jobId, completionState) {
  const job = await loadJobOrThrow(jobId);

  const nextJob = await updateFollowerScrapeJob(jobId, {
    status: "completed",
    phase: "completed",
    stats: {
      ...(job.stats || {}),
      currentLeadCount: completionState.leadCount,
      rawLeadCount: completionState.rawLeadCount,
      duplicateLeadCount: completionState.duplicateLeadCount,
      heyreachListCount: completionState.listCount,
      settledAfterSeconds: completionState.settledAfterSeconds,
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
        status:
          completionState.enrichment.status === "skipped" ? "skipped" : "completed",
        currentBatchLeads: [],
      },
      save: {
        ...(job.stepCounts?.save || {}),
        status: "completed",
        doNotFunnel: completionState.doNotFunnel,
        leadTable: completionState.leadTable,
        insertedCount: completionState.insertedCount,
        firstInsertedId: completionState.firstInsertedId,
      },
    },
  });
  await logJob(
    jobId,
    "info",
    "job_completed",
    "The follower scrape job completed and all lead rows were saved.",
    {
      leadCount: completionState.leadCount,
      pagesFetched: completionState.pagesFetched,
      settledAfterSeconds: completionState.settledAfterSeconds,
      finalizedBecause: completionState.finalizedBecause,
      enrichment: completionState.enrichment,
      insertedCount: completionState.insertedCount,
      firstInsertedId: completionState.firstInsertedId,
    },
  );

  return nextJob;
}

async function markJobFailedStep(jobId, message) {
  const job = await loadJobOrThrow(jobId);

  const failedJob = await updateFollowerScrapeJob(jobId, {
    status: "failed",
    phase: "failed",
    error_message: message,
    step_counts: normalizeStepCountsForFailure(job.stepCounts),
  });
  await logJob(jobId, "error", "job_failed", message, {
    status: failedJob.status,
    phase: failedJob.phase,
  });

  return failedJob;
}

async function markJobCancelledStep(jobId) {
  const job = await loadJobOrThrow(jobId);

  const cancelledJob = await updateFollowerScrapeJob(jobId, {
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
  await logJob(jobId, "warn", "job_cancelled", "The follower scrape job was cancelled.", {
    status: cancelledJob.status,
    phase: cancelledJob.phase,
  });

  return cancelledJob;
}

function buildWebhookPayload(job) {
  const stepCounts = job.stepCounts || {};
  const enrichment = stepCounts.enrichment || {};
  const save = stepCounts.save || {};
  const settle = stepCounts.settle || {};
  const fetch = stepCounts.fetch || {};

  return {
    message:
      job.status === "completed"
        ? `Follower scrape job ${job.id} completed`
        : `Follower scrape job ${job.id} finished with status ${job.status}`,
    jobKind: "followers",
    jobId: job.id,
    status: job.status,
    phase: job.phase,
    doNotFunnel: job.doNotFunnel,
    scrapeName: buildFollowerListName(job.companyName),
    company: {
      name: job.companyName,
      urn: job.companyUrn,
    },
    sender: {
      id: job.selectedAccountId,
      label: job.selectedAccountLabel,
    },
    goLoginProfile: job.stats?.goLoginProfile || null,
    linkedinProfile: job.stats?.linkedinProfile || null,
    position: {
      status: stepCounts.position?.status || "pending",
      title: POSITION_TITLE,
      headline: POSITION_HEADLINE,
      startYear: stepCounts.position?.startYear ?? null,
      startMonth: stepCounts.position?.startMonth ?? null,
      positionId: stepCounts.position?.positionId ?? null,
      reverted: stepCounts.cleanup?.status === "completed",
      revertStatus: stepCounts.cleanup?.status || "pending",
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
      rawLeadCount: fetch.rawLeadCount || job.stats?.rawLeadCount || 0,
      duplicateLeadCount:
        fetch.duplicateCount || job.stats?.duplicateLeadCount || 0,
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
      leadTable:
        save.leadTable ||
        getFollowerLeadTable({ doNotFunnel: job.doNotFunnel }),
    },
    errorMessage: job.errorMessage || null,
  };
}

async function sendCompletionWebhookStep(jobId, payload) {
  const job = await loadJobOrThrow(jobId);

  if (!JOB_COMPLETE_WEBHOOK_URL) {
    await updateFollowerScrapeJob(jobId, {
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

  await updateFollowerScrapeJob(jobId, {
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
    "Sending the follower completion webhook after saving the final logs.",
    {
      destination: JOB_COMPLETE_WEBHOOK_URL,
      payloadSummary: compactObject({
        jobId: payload.jobId,
        jobKind: payload.jobKind,
        scrapeName: payload.scrapeName,
        status: payload.status,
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

    await updateFollowerScrapeJob(jobId, {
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
        ? "The follower completion webhook was delivered successfully."
        : "The follower completion webhook returned a non-success status.",
      {
        destination: JOB_COMPLETE_WEBHOOK_URL,
        responseStatus: response.status,
      },
    );
  } catch (error) {
    await updateFollowerScrapeJob(jobId, {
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

/** Jobs for one company take turns from here on, so nobody is saved twice. */
async function waitToSaveStep(jobId, job) {
  let waiting = false;

  return acquireLock(`save-followers:${job.companyUrn || job.companyName}:${job.doNotFunnel}`, {
    onWait: async () => {
      await ensureJobNotCancelled(jobId);

      if (!waiting) {
        waiting = true;
        await updateFollowerScrapeJob(jobId, { phase: "waiting-to-save" });
        await logJob(
          jobId,
          "info",
          "waiting_to_save",
          "Another job is saving leads for the same company, so this one waits to avoid duplicates.",
        );
      }
    },
  });
}

// options can replace addPosition and removePosition, so tests never open LinkedIn.
export async function runFollowerScrapeJob(jobId, options = {}) {
  let endSaving = null;

  try {
    await ensureJobNotCancelled(jobId);
    const queuedJob = await loadJobOrThrow(jobId);
    await logJob(
      jobId,
      "info",
      "job_execution_started",
      "The worker started executing the follower scrape job.",
      {
        companyName: queuedJob.companyName,
        companyUrn: queuedJob.companyUrn,
        searchUrl: queuedJob.searchUrl,
        createdByEmail: queuedJob.createdByEmail,
        doNotFunnel: queuedJob.doNotFunnel,
        goLoginProfileId: queuedJob.goLoginProfile?.id || null,
        goLoginProfileName: queuedJob.goLoginProfile?.name || null,
      },
    );

    // Step 1: prepare the LinkedIn profile. On a retry where the position is
    // still there, skip it — adding it again would create a duplicate entry. It is
    // checked here because a revert can finish after the retry was queued.
    if (canSkipPositionSetup(queuedJob.stepCounts)) {
      await logJob(
        jobId,
        "info",
        "position_setup_skipped",
        queuedJob.stepCounts.position.manual === true
          ? "The company was already changed manually, so this job goes straight to scraping and will not revert it."
          : "The LinkedIn position was already set on an earlier attempt, so this retry goes straight to scraping.",
        {
          vanityName: queuedJob.stepCounts.position.vanityName || null,
          goLoginProfileId: queuedJob.goLoginProfile?.id || null,
          retryCount: queuedJob.retryCount || 0,
        },
      );
    } else {
      await preparePositionStep(jobId, queuedJob, options);
    }

    await ensureJobNotCancelled(jobId);

    const chunkPlan = await prepareChunkPlanStep(jobId, await loadJobOrThrow(jobId));
    const job = await loadJobOrThrow(jobId);
    const chunks = chunkPlan.chunks;
    const storedLists = Array.isArray(job.stepCounts?.settle?.lists)
      ? job.stepCounts.settle.lists.filter((item) => item?.listId)
      : [];
    const canResumeLists =
      job.stepCounts?.settle?.status === "completed" &&
      (storedLists.length > 0 || Boolean(job.listId));
    let lists = canResumeLists
      ? storedLists.length
        ? storedLists
        : [
            {
              listId: job.listId,
              searchUrl: job.searchUrl,
              chunkIndex: 0,
              expectedResults: chunkPlan.rootTotal,
              leadCount: Number(job.stepCounts?.settle?.currentLeadCount || 0),
            },
          ]
      : [];
    let started = {
      token: null,
      selectedAccountId: job.selectedAccountId,
      selectedAccountLabel: job.selectedAccountLabel,
    };
    const allChunksStartedAt = Date.now();

    if (canResumeLists) {
      await logJob(
        jobId,
        "info",
        "heyreach_lists_reused",
        `Resuming from ${lists.length} Heyreach list${lists.length === 1 ? "" : "s"} this job already produced.`,
        {
          listIds: lists.map((item) => item.listId),
          leadCount: lists.reduce((sum, item) => sum + Number(item.leadCount || 0), 0),
          retryCount: job.retryCount || 0,
        },
      );
    } else {
      const token = await ensureAccessToken();
      const accountPayload = await loadValidAccounts({
        token,
        orgUnitId: job.orgUnitId,
      });
      // Every chunk uses the same explicitly selected HeyReach sender.
      const selectedAccount = chooseAccount(accountPayload.items || [], job.senderChoice);
      started = {
        token,
        selectedAccountId: String(selectedAccount.id),
        selectedAccountLabel: selectedAccount.label,
      };

      for (let chunkIndex = 0; chunkIndex < chunks.length; chunkIndex += 1) {
        const chunkItem = chunks[chunkIndex];
        let completedList = null;

        for (let attempt = 1; attempt <= MAX_HEYREACH_ATTEMPTS; attempt += 1) {
          await ensureJobNotCancelled(jobId);
          await waitBeforeSalesNavChunk(jobId, {
            attempt,
            chunkIndex,
            chunkCount: chunks.length,
            completedLists: lists,
          });

          if (attempt > 1) {
            await restartHeyreachStageStep(jobId, {
              attempt,
              chunkIndex,
              chunkCount: chunks.length,
              completedLists: lists,
            });
          }

          const current = await startScrapeStep(jobId, {
            attempt,
            chunkItem,
            chunkIndex,
            chunkCount: chunks.length,
            token,
            selectedAccount,
            completedLists: lists,
          });
          let settleState = {
            pollCount: 0,
            finalizedBecause: null,
            currentLeadCount: 0,
            startedAt: Date.now(),
            attempt,
          };

          while (true) {
            await ensureJobNotCancelled(jobId);
            const observation = await fetchHeyreachListStatusStep(jobId, {
              token,
              orgUnitId: job.orgUnitId,
              listId: current.listId,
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
              listId: current.listId,
              searchUrl: chunkItem.url,
              chunkIndex,
              chunkNumber: chunkIndex + 1,
              expectedResults: chunkItem.total,
              leadCount: settleState.currentLeadCount,
              pollCount: settleState.pollCount,
              settledAfterSeconds: Math.floor(
                Math.max(0, Date.now() - settleState.startedAt) / 1000,
              ),
              finalizedBecause: settleState.finalizedBecause,
              attempt,
            };
            break;
          }

          await logJob(
            jobId,
            "warn",
            "heyreach_attempt_finished_without_leads",
            "Heyreach finished a chunk without visible follower leads, so the worker will retry it.",
            {
              attempt,
              maxAttempts: MAX_HEYREACH_ATTEMPTS,
              chunkNumber: chunkIndex + 1,
              chunkCount: chunks.length,
            },
          );
        }

        if (!completedList) {
          throw new Error(HEYREACH_STAGE_FAILED_MESSAGE);
        }

        lists.push(completedList);
        const currentJob = await loadJobOrThrow(jobId);
        const aggregateLeadCount = lists.reduce(
          (sum, item) => sum + Number(item.leadCount || 0),
          0,
        );
        await updateFollowerScrapeJob(jobId, {
          list_id: lists[0].listId,
          stats: {
            ...(currentJob.stats || {}),
            currentLeadCount: aggregateLeadCount,
            chunkLists: lists,
          },
          step_counts: {
            ...(currentJob.stepCounts || {}),
            scrape: {
              ...(currentJob.stepCounts?.scrape || {}),
              status: chunkIndex === chunks.length - 1 ? "completed" : "running",
              chunkCount: chunks.length,
              completedChunks: lists.length,
              lists,
            },
            settle: {
              ...(currentJob.stepCounts?.settle || {}),
              status: chunkIndex === chunks.length - 1 ? "completed" : "running",
              chunkCount: chunks.length,
              completedChunks: lists.length,
              currentLeadCount: aggregateLeadCount,
              pollCount: lists.reduce(
                (sum, item) => sum + Number(item.pollCount || 0),
                0,
              ),
              lists,
              finalizedBecause:
                chunkIndex === chunks.length - 1 ? "all_chunks_completed" : null,
            },
          },
        });
      }
    }

    if (!lists.length || !started.selectedAccountId) {
      throw new Error(HEYREACH_STAGE_FAILED_MESSAGE);
    }

    const settledAfterSeconds = canResumeLists
      ? Number(job.stepCounts?.settle?.settledAfterSeconds || 0)
      : Math.floor(Math.max(0, Date.now() - allChunksStartedAt) / 1000);
    const collected = await collectChunkLeadsStep(jobId, lists);
    const leadCount = collected.leads.length;
    await ensureJobNotCancelled(jobId);
    endSaving = await waitToSaveStep(jobId, queuedJob);
    const { doNotFunnel, leadTable, skipEnrichment } =
      await prepareLeadInsertStep(jobId, leadCount);
    const progress = await loadSavedProgress(queuedJob);
    const unsavedLeads = collected.leads.filter(
      ({ lead }) => !progress.savedKeys.has(savedLeadKey(buildFollowerLeadBaseRow({ lead }))),
    );
    const enrichment = {
      status: skipEnrichment ? "skipped" : "running",
      reason: skipEnrichment ? "user_requested" : null,
      total: leadCount,
      completed: leadCount - unsavedLeads.length,
      succeeded: progress.succeeded,
      failed: progress.failed,
      skipped: progress.skipped,
      reused: 0,
      alreadyHad: 0,
      batchSize: ENRICHMENT_BATCH_SIZE,
      batchWindow: ENRICHMENT_BATCH_WINDOW,
      totalBatches: Math.ceil(unsavedLeads.length / ENRICHMENT_BATCH_SIZE),
      currentBatchLeads: [],
      recentFeed: [],
      batchesCompleted: 0,
    };
    const save = {
      doNotFunnel,
      leadTable,
      insertedCount: progress.insertedCount,
      firstInsertedId: progress.firstInsertedId,
      skipEnrichment,
    };
    await processLeadsStep({
      jobId,
      leads: unsavedLeads,
      queuedJob,
      started,
      enrichment,
      save,
    });

    endSaving();

    // Everything succeeded, so put the LinkedIn profile back.
    await cleanupPositionStep(jobId, await loadJobOrThrow(jobId), options);

    const completedJob = await markJobCompletedStep(jobId, {
      leadCount,
      pagesFetched: collected.pagesFetched,
      rawLeadCount: collected.rawLeadCount,
      duplicateLeadCount: collected.rawLeadCount - leadCount,
      listCount: lists.length,
      settledAfterSeconds,
      finalizedBecause: "all_chunks_completed",
      enrichment,
      doNotFunnel,
      leadTable,
      insertedCount: save.insertedCount,
      firstInsertedId: save.firstInsertedId,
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
    endSaving?.();
    const message = error instanceof Error ? error.message : "Follower scrape job failed";
    let currentJob = null;

    try {
      currentJob = await getFollowerScrapeJob(jobId);
    } catch {
      currentJob = null;
    }

    if (currentJob?.status === "cancelled" || error instanceof FollowerJobCancelledError) {
      await markJobCancelledStep(jobId);
      await revertAfterUnfinishedRun(jobId, options);
      throw error;
    }

    // Before the job is marked failed, so nobody can retry it halfway through and the
    // webhook reports the result.
    await revertAfterUnfinishedRun(jobId, options);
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
  }
}
