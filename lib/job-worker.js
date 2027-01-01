import {
  claimScrapeJobForRun,
  listPendingScrapeJobs,
  listRunningScrapeJobs,
  updateScrapeJob,
} from "./jobs.js";
import { appendJobLog, errorContext } from "./job-logs.js";
import { optionalEnv } from "./env.js";
import { isLocalTestMode } from "./job-queue-mode.js";
import {
  accountKeys,
  areFree,
  hold,
  isHeldHere,
  parallelJobLimit,
  release,
  setHeldElsewhere,
  warnSingleJobRule,
} from "./job-slots.js";
import { normalizeStepCountsForFailure, runScrapeJob } from "../workflows/scrape-job.js";
import { startNextFollowerJob } from "./follower-job-worker.js";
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

/** Fails jobs whose worker is gone. A job of this worker may be quiet for long pauses. */
async function recoverStaleRunningJobs(staleRunningJobMs) {
  const others = (await listRunningScrapeJobs()).filter((job) => !isHeldHere(job.id));
  const stale = others.filter((job) => isJobStale(job, staleRunningJobMs));

  for (const job of stale) {
    await failStaleJob(job, staleRunningJobMs);
  }

  setHeldElsewhere("product", others.filter((job) => !stale.includes(job)));
}

async function failStaleJob(runningJob, staleRunningJobMs) {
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
}

async function claimNextPendingJob() {
  // The oldest job whose LinkedIn accounts are free. A stopped job that was retried
  // may still be winding down here.
  const nextPendingJob = (await listPendingScrapeJobs()).find(
    (job) => !isHeldHere(job.id) && areFree(accountKeys(job)),
  );

  if (!nextPendingJob) {
    return null;
  }

  hold(nextPendingJob.id, accountKeys(nextPendingJob));

  try {
    const job = await claimScrapeJobForRun(nextPendingJob.id);

    if (!job) {
      release(nextPendingJob.id);
    }
    return job;
  } catch (error) {
    release(nextPendingJob.id);

    if (error instanceof Error && looksLikeSingleActiveConstraint(error.message)) {
      warnSingleJobRule();
      return null;
    }

    throw error;
  }
}

/** Starts the next product job. Returns { done }, or null when there is none to start. */
export async function startNextJob(options = {}) {
  const staleRunningJobMs = parseMilliseconds(
    options.staleRunningJobMs ?? optionalEnv("JOB_STALE_RUNNING_JOB_MS"),
    DEFAULT_STALE_RUNNING_JOB_MS,
  );

  // The live worker owns recovery; a local worker must not fail the team's jobs.
  if (!isLocalTestMode()) {
    await recoverStaleRunningJobs(staleRunningJobMs);
  }

  const claimedJob = await claimNextPendingJob();

  return claimedJob
    ? { done: runClaimedJob(claimedJob).finally(() => release(claimedJob.id)) }
    : null;
}

async function runClaimedJob(claimedJob) {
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
      return;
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
}

/**
 * Keeps up to MAX_PARALLEL_JOBS jobs running. Product jobs go first; follower jobs
 * have their own queue and fill the places that are left.
 */
export async function runWorkerLoop(options = {}) {
  const pollIntervalMs = parseMilliseconds(
    options.pollIntervalMs ?? optionalEnv("JOB_WORKER_POLL_INTERVAL_MS"),
    DEFAULT_POLL_INTERVAL_MS,
  );
  const signal = options.signal || { aborted: false };
  const limit = options.parallelJobs ?? parallelJobLimit();
  const running = new Set();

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

    let pauseMs = pollIntervalMs;

    try {
      while (running.size < limit && !signal.aborted) {
        // Follower jobs have no local queue, so a local worker leaves them alone.
        const started =
          (await startNextJob(options)) ||
          (isLocalTestMode() ? null : await startNextFollowerJob(options));

        if (!started) {
          break;
        }

        const run = started.done
          .catch((error) => {
            // One broken job must not stop the others.
            const message = error instanceof Error ? error.message : String(error);
            console.error(`[worker] A job ended unexpectedly: ${message}`);
          })
          .finally(() => running.delete(run));
        running.add(run);
      }
      consecutiveErrors = 0;
    } catch (error) {
      // Claiming a job means network calls to Supabase, and a transient failure
      // there used to escape as an uncaught exception and kill the process —
      // which silently stopped all job processing with no signal in the UI.
      // Back off and keep polling instead.
      consecutiveErrors += 1;
      pauseMs = Math.min(pollIntervalMs * 2 ** (consecutiveErrors - 1), 60000);
      const message = error instanceof Error ? error.message : String(error);

      console.error(
        `[worker] Queue poll failed (${consecutiveErrors} in a row): ${message}. Retrying in ${Math.round(pauseMs / 1000)}s.`,
      );
      await wait(pauseMs);
      continue;
    }

    // A finished job frees its place, so look for the next one right away.
    await Promise.race([wait(pauseMs), ...running]);
  }

  await Promise.all(running);
}
