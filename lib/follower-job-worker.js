import {
  claimFollowerScrapeJobForRun,
  getActiveFollowerScrapeJob,
  getNextFollowerJobToRevert,
  getNextPendingFollowerScrapeJob,
  updateFollowerScrapeJob,
} from "./follower-jobs.js";
import { requestPositionRevert } from "./follower-position.js";
import { appendJobLog, errorContext } from "./job-logs.js";
import { optionalEnv } from "./env.js";
import {
  cleanupPositionStep,
  normalizeStepCountsForFailure,
  runFollowerScrapeJob,
} from "../workflows/follower-scrape-job.js";

const DEFAULT_STALE_RUNNING_JOB_MS = 15 * 60 * 1000;

function parseMilliseconds(value, fallback) {
  const parsed = Number(value);
  return Number.isFinite(parsed) && parsed > 0 ? parsed : fallback;
}

function looksLikeSingleActiveConstraint(message) {
  return (
    typeof message === "string" &&
    (message.includes("follower_scrape_jobs_single_active_idx") ||
      message.includes("duplicate key value") ||
      message.includes("unique constraint"))
  );
}

function looksLikeMissingFollowerTable(message) {
  return (
    typeof message === "string" &&
    (message.includes("follower_scrape_jobs") || message.includes("Could not find the table")) &&
    (message.includes("HTTP 404") || message.includes("Could not find the table"))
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
  const runningJob = await getActiveFollowerScrapeJob();

  if (!runningJob || !isJobStale(runningJob, staleRunningJobMs)) {
    return false;
  }

  await updateFollowerScrapeJob(runningJob.id, {
    status: "failed",
    phase: "failed",
    error_message:
      "The worker stopped updating this job for too long, so it was marked failed automatically.",
    step_counts: requestPositionRevert(normalizeStepCountsForFailure(runningJob.stepCounts)),
  });
  await appendJobLog(runningJob.id, {
    source: "follower-worker",
    level: "error",
    event: "stale_job_recovered",
    message: "The worker marked a stale running follower job as failed.",
    context: {
      staleRunningJobMs,
      updatedAt: runningJob.updatedAt,
      createdAt: runningJob.createdAt,
    },
  });

  return true;
}

async function claimNextPendingJob() {
  const nextPendingJob = await getNextPendingFollowerScrapeJob();

  if (!nextPendingJob) {
    return null;
  }

  try {
    return await claimFollowerScrapeJobForRun(nextPendingJob.id);
  } catch (error) {
    if (error instanceof Error && looksLikeSingleActiveConstraint(error.message)) {
      return null;
    }

    throw error;
  }
}

export async function processNextFollowerJobOnce(options = {}) {
  const staleRunningJobMs = parseMilliseconds(
    options.staleRunningJobMs ?? optionalEnv("JOB_STALE_RUNNING_JOB_MS"),
    DEFAULT_STALE_RUNNING_JOB_MS,
  );

  let claimedJob = null;

  try {
    await recoverStaleRunningJob(staleRunningJobMs);

    // Before the next job, which may use the same LinkedIn profile.
    const jobToRevert = await getNextFollowerJobToRevert();

    if (jobToRevert) {
      await cleanupPositionStep(jobToRevert.id, jobToRevert, options);
      return true;
    }

    claimedJob = await claimNextPendingJob();
  } catch (error) {
    // The follower tables are optional; a worker running against a database that
    // has not been migrated yet should keep draining the product queue.
    if (error instanceof Error && looksLikeMissingFollowerTable(error.message)) {
      return false;
    }

    throw error;
  }

  if (!claimedJob) {
    return false;
  }

  await appendJobLog(claimedJob.id, {
    source: "follower-worker",
    level: "info",
    event: "job_claimed",
    message: "The worker claimed the next queued follower job.",
    context: {
      claimedAt: new Date().toISOString(),
      companyName: claimedJob.companyName,
      companyUrn: claimedJob.companyUrn,
    },
  });

  try {
    await runFollowerScrapeJob(claimedJob.id, options);
  } catch (error) {
    if (error instanceof Error && error.name === "JobCancelledError") {
      return true;
    }

    const message = error instanceof Error ? error.message : String(error);
    await appendJobLog(claimedJob.id, {
      source: "follower-worker",
      level: "error",
      event: "job_run_error",
      message,
      context: errorContext(error),
    });
    console.error(`[worker] Follower job ${claimedJob.id} exited with error: ${message}`);
  }

  return true;
}
