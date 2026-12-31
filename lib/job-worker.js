import {
  claimScrapeJobForRun,
  getActiveScrapeJob,
  getNextPendingScrapeJob,
  updateScrapeJob,
} from "./jobs.js";
import { appendJobLog, errorContext } from "./job-logs.js";
import { optionalEnv } from "./env.js";
import { isLocalTestMode } from "./job-queue-mode.js";
import { normalizeStepCountsForFailure, runScrapeJob } from "../workflows/scrape-job.js";
import { processNextFollowerJobOnce } from "./follower-job-worker.js";
import { queueDueWeeklySearches } from "./weekly-searches.js";

const DEFAULT_POLL_INTERVAL_MS = 3000;
const DEFAULT_STALE_RUNNING_JOB_MS = 15 * 60 * 1000;
const WEEKLY_SEARCH_CHECK_MS = 60 * 1000;

function wait(milliseconds) {
  return new Promise((resolve) => {
    setTimeout(resolve, milliseconds);
  });
}

function parseMilliseconds(value, fallback) {
  const parsed = Number(value);
  return Number.isFinite(parsed) && parsed > 0 ? parsed : fallback;
}

function looksLikeSingleActiveConstraint(message) {
  return (
    typeof message === "string" &&
    (message.includes("scrape_jobs_single_active_idx") ||
      message.includes("duplicate key value") ||
      message.includes("unique constraint"))
  );
}

function isJobStale(job, staleRunningJobMs) {
  const reference = job?.updatedAt || job?.createdAt;

  if (!reference) {
    return false;
  }

  const updatedAt = new Date(reference).getTime();

  if (!Number.isFinite(updatedAt)) {
    return false;
  }

  return Date.now() - updatedAt >= staleRunningJobMs;
}

async function recoverStaleRunningJob(staleRunningJobMs) {
  const runningJob = await getActiveScrapeJob();

  if (!runningJob || !isJobStale(runningJob, staleRunningJobMs)) {
    return false;
  }

  await updateScrapeJob(runningJob.id, {
    status: "failed",
    phase: "failed",
    error_message:
      "The worker stopped updating this job for too long, so it was marked failed automatically.",
    step_counts: normalizeStepCountsForFailure(runningJob.stepCounts),
  });
  await appendJobLog(runningJob.id, {
    source: "worker",
    level: "error",
    event: "stale_job_recovered",
    message: "The worker marked a stale running job as failed.",
    context: {
      staleRunningJobMs,
      updatedAt: runningJob.updatedAt,
      createdAt: runningJob.createdAt,
    },
  });

  return true;
}

async function claimNextPendingJob() {
  const nextPendingJob = await getNextPendingScrapeJob();

  if (!nextPendingJob) {
    return null;
  }

  try {
    return await claimScrapeJobForRun(nextPendingJob.id);
  } catch (error) {
    if (error instanceof Error && looksLikeSingleActiveConstraint(error.message)) {
      return null;
    }

    throw error;
  }
}

export async function processNextJobOnce(options = {}) {
  const staleRunningJobMs = parseMilliseconds(
    options.staleRunningJobMs ?? optionalEnv("JOB_STALE_RUNNING_JOB_MS"),
    DEFAULT_STALE_RUNNING_JOB_MS,
  );

  // The live worker owns recovery; a local worker must not fail the team's jobs.
  if (!isLocalTestMode()) {
    await recoverStaleRunningJob(staleRunningJobMs);
  }

  const claimedJob = await claimNextPendingJob();

  if (!claimedJob) {
    return false;
  }

  await appendJobLog(claimedJob.id, {
    source: "worker",
    level: "info",
    event: "job_claimed",
    message: "The worker claimed the next queued job.",
    context: {
      claimedAt: new Date().toISOString(),
    },
  });

  try {
    await runScrapeJob(claimedJob.id);
  } catch (error) {
    if (error instanceof Error && error.name === "JobCancelledError") {
      return true;
    }

    const message = error instanceof Error ? error.message : String(error);
    await appendJobLog(claimedJob.id, {
      source: "worker",
      level: "error",
      event: "job_run_error",
      message,
      context: errorContext(error),
    });
    console.error(`[worker] Job ${claimedJob.id} exited with error: ${message}`);
  }

  return true;
}

export async function runWorkerLoop(options = {}) {
  const pollIntervalMs = parseMilliseconds(
    options.pollIntervalMs ?? optionalEnv("JOB_WORKER_POLL_INTERVAL_MS"),
    DEFAULT_POLL_INTERVAL_MS,
  );
  const signal = options.signal || { aborted: false };

  let consecutiveErrors = 0;
  let nextWeeklyCheckAt = 0;

  while (!signal.aborted) {
    if (Date.now() >= nextWeeklyCheckAt) {
      nextWeeklyCheckAt = Date.now() + WEEKLY_SEARCH_CHECK_MS;

      try {
        await queueDueWeeklySearches();
      } catch (error) {
        // Jobs that people queued themselves must keep running.
        const message = error instanceof Error ? error.message : String(error);
        console.error(`[worker] Could not check the weekly searches: ${message}`);
      }
    }

    try {
      const didWork = await processNextJobOnce(options);

      if (didWork || signal.aborted) {
        consecutiveErrors = 0;
        continue;
      }

      // Follower scrapes live in their own queue and are drained by the same
      // worker process, only once the product queue is idle.
      // Follower jobs have no local queue, so a local worker leaves them alone.
      const didFollowerWork = isLocalTestMode()
        ? false
        : await processNextFollowerJobOnce(options);
      consecutiveErrors = 0;

      if (didFollowerWork || signal.aborted) {
        continue;
      }
    } catch (error) {
      // Claiming a job means network calls to Supabase, and a transient failure
      // there used to escape as an uncaught exception and kill the process —
      // which silently stopped all job processing with no signal in the UI.
      // Back off and keep polling instead.
      consecutiveErrors += 1;
      const backoffMs = Math.min(pollIntervalMs * 2 ** (consecutiveErrors - 1), 60000);
      const message = error instanceof Error ? error.message : String(error);

      console.error(
        `[worker] Queue poll failed (${consecutiveErrors} in a row): ${message}. Retrying in ${Math.round(backoffMs / 1000)}s.`,
      );

      await wait(backoffMs);
      continue;
    }

    await wait(pollIntervalMs);
  }
}
