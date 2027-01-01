import {
  claimFollowerScrapeJobForRun,
  listFollowerJobsToRevert,
  listPendingFollowerScrapeJobs,
  listRunningFollowerScrapeJobs,
  updateFollowerScrapeJob,
} from "./follower-jobs.js";
import {
  accountKeys,
  areFree,
  hold,
  isHeldHere,
  release,
  setHeldElsewhere,
  warnSingleJobRule,
} from "./job-slots.js";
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

/** Fails jobs whose worker is gone. A job of this worker may be quiet for long pauses. */
async function recoverStaleRunningJobs(staleRunningJobMs) {
  const others = (await listRunningFollowerScrapeJobs()).filter((job) => !isHeldHere(job.id));
  const stale = others.filter((job) => isJobStale(job, staleRunningJobMs));

  for (const job of stale) {
    await failStaleJob(job, staleRunningJobMs);
  }

  setHeldElsewhere("follower", others.filter((job) => !stale.includes(job)));
}

async function failStaleJob(runningJob, staleRunningJobMs) {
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
}

/** The oldest job that is not still ending in this worker and whose accounts are free. */
function findStartable(jobs) {
  return jobs.find((job) => !isHeldHere(job.id) && areFree(accountKeys(job)));
}

async function claimNextPendingJob() {
  const nextPendingJob = findStartable(await listPendingFollowerScrapeJobs());

  if (!nextPendingJob) {
    return null;
  }

  hold(nextPendingJob.id, accountKeys(nextPendingJob));

  try {
    const job = await claimFollowerScrapeJobForRun(nextPendingJob.id);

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

/** Starts the next follower job. Returns { done }, or null when there is none to start. */
export async function startNextFollowerJob(options = {}) {
  const staleRunningJobMs = parseMilliseconds(
    options.staleRunningJobMs ?? optionalEnv("JOB_STALE_RUNNING_JOB_MS"),
    DEFAULT_STALE_RUNNING_JOB_MS,
  );

  let claimedJob = null;

  try {
    await recoverStaleRunningJobs(staleRunningJobMs);

    // Before the next job, which may use the same LinkedIn profile.
    const jobToRevert = findStartable(await listFollowerJobsToRevert());

    if (jobToRevert) {
      hold(jobToRevert.id, accountKeys(jobToRevert));
      return {
        done: cleanupPositionStep(jobToRevert.id, jobToRevert, options).finally(() =>
          release(jobToRevert.id),
        ),
      };
    }

    claimedJob = await claimNextPendingJob();
  } catch (error) {
    // The follower tables are optional; a worker running against a database that
    // has not been migrated yet should keep draining the product queue.
    if (error instanceof Error && looksLikeMissingFollowerTable(error.message)) {
      return null;
    }

    throw error;
  }

  return claimedJob
    ? { done: runClaimedJob(claimedJob, options).finally(() => release(claimedJob.id)) }
    : null;
}

async function runClaimedJob(claimedJob, options) {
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
      return;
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
}
