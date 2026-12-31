import { createHash } from "node:crypto";
import { isLocalTestMode, isWaitingJobStatus } from "./job-queue-mode.js";
import { appendJobLog } from "./job-logs.js";
import { createScrapeJob, getScrapeJob } from "./jobs.js";
import {
  supabaseDeleteRows,
  supabaseGet,
  supabaseInsertRows,
  supabasePatchRows,
} from "./supabase-rest.js";

const TABLE = "weekly_searches";
const WEEK_MS = 7 * 24 * 60 * 60 * 1000;
const MISSING_TABLE_MESSAGE =
  "Weekly searches are not set up in this database. Run supabase/migrations/20270101000000_weekly_searches.sql first.";

function isMissingTable(error) {
  return error instanceof Error && error.message.includes(`${TABLE} failed with HTTP 404`);
}

async function withTable(action) {
  try {
    return await action();
  } catch (error) {
    throw isMissingTable(error) ? new Error(MISSING_TABLE_MESSAGE) : error;
  }
}

function byId(id) {
  return `id=eq.${encodeURIComponent(String(id))}`;
}

/** Keeps the weekday and time, and skips weeks that were missed. */
export function nextWeeklyRun(previous, now = new Date()) {
  const start = new Date(previous).getTime();
  const weeks = Math.max(1, Math.floor((now.getTime() - start) / WEEK_MS) + 1);
  return new Date(start + weeks * WEEK_MS).toISOString();
}

function mapSearch(row, job = null) {
  return {
    id: row.id,
    createdByEmail: row.created_by_email,
    enabled: row.enabled,
    productName: row.job_settings.productName,
    searchUrl: row.job_settings.searchUrl,
    doNotFunnel: row.job_settings.doNotFunnel === true,
    nextRunAt: row.next_run_at,
    lastRunAt: row.last_run_at,
    lastError: row.last_error,
    lastJob: job
      ? {
          id: job.id,
          status: job.status,
          savedCount: Number(job.stepCounts?.save?.insertedCount || 0),
          errorMessage: job.errorMessage,
        }
      : null,
  };
}

export async function listWeeklySearches() {
  let rows;

  try {
    rows = await supabaseGet(TABLE, "select=*&order=created_at.desc");
  } catch (error) {
    if (isMissingTable(error)) {
      return [];
    }
    throw error;
  }

  return Promise.all(
    rows.map(async (row) =>
      mapSearch(row, row.last_job_id ? await getScrapeJob(row.last_job_id) : null),
    ),
  );
}

/** Repeats the search of an existing job, with the same settings, every week. */
export async function createWeeklySearch(jobId, user) {
  if (isLocalTestMode()) {
    throw new Error("Weekly searches are run by the live worker, so they are off in local test mode");
  }

  const job = await getScrapeJob(jobId);

  if (!job) {
    return null;
  }

  const settings = {
    searchUrl: job.searchUrl,
    productId: job.productId,
    productName: job.productName,
    peeranalystLink: job.peeranalystLink,
    productColor: job.productColor,
    doNotFunnel: job.doNotFunnel,
    chunkSalesNav: job.chunkSalesNav,
    goLoginProfileId: job.goLoginProfile?.id || null,
    goLoginProfileName: job.goLoginProfile?.name || null,
    senderChoice: job.senderChoice,
    orgUnitId: job.orgUnitId,
  };
  const identity = [job.searchUrl, job.productId, job.productColor, job.doNotFunnel];

  try {
    const [row] = await withTable(() =>
      supabaseInsertRows(TABLE, [
        {
          created_by_user_id: user?.id || null,
          created_by_email: user?.email || null,
          job_settings: settings,
          dedupe_key: createHash("sha256").update(JSON.stringify(identity)).digest("hex"),
          next_run_at: new Date(Date.now() + WEEK_MS).toISOString(),
        },
      ]),
    );
    return mapSearch(row);
  } catch (error) {
    if (error instanceof Error && error.message.includes("duplicate key value")) {
      throw new Error("This search already repeats weekly for this product");
    }
    throw error;
  }
}

/** `action` is "pause", "resume" or "run-now". Returns null when the search is gone. */
export async function changeWeeklySearch(id, action) {
  const [row] = await withTable(() => supabaseGet(TABLE, `select=*&${byId(id)}`));

  if (!row) {
    return null;
  }

  const now = new Date();
  const patch = { enabled: action !== "pause", updated_at: now.toISOString() };

  if (action === "run-now") {
    patch.next_run_at = now.toISOString();
  } else if (action === "resume" && new Date(row.next_run_at) <= now) {
    // Resuming must not start a scrape for the weeks it was paused.
    patch.next_run_at = nextWeeklyRun(row.next_run_at, now);
  }

  const [updated] = await supabasePatchRows(TABLE, byId(id), patch);
  return updated ? mapSearch(updated) : null;
}

export async function deleteWeeklySearch(id) {
  await withTable(() => supabaseDeleteRows(TABLE, byId(id)));
}

// The same search and due time always give the same job id, so a crash or a second
// worker cannot queue one week twice.
function jobIdForRun(search) {
  const hash = createHash("sha256")
    .update(`${search.id}|${new Date(search.next_run_at).getTime()}`)
    .digest("hex");
  return `${hash.slice(0, 8)}-${hash.slice(8, 12)}-4${hash.slice(13, 16)}-8${hash.slice(17, 20)}-${hash.slice(20, 32)}`;
}

async function queueRun(search, now) {
  const lastJob = search.last_job_id ? await getScrapeJob(search.last_job_id) : null;

  if (lastJob && (lastJob.status === "running" || isWaitingJobStatus(lastJob.status))) {
    return false; // Stays due until the previous run ends.
  }

  const jobId = jobIdForRun(search);

  try {
    await createScrapeJob({
      ...search.job_settings,
      id: jobId,
      weeklySearchId: search.id,
      user: { id: search.created_by_user_id, email: search.created_by_email },
    });
  } catch (error) {
    if (!(error instanceof Error && error.message.includes("scrape_jobs_pkey"))) {
      throw error;
    }
  }

  await supabasePatchRows(
    TABLE,
    `${byId(search.id)}&next_run_at=eq.${encodeURIComponent(search.next_run_at)}`,
    {
      last_job_id: jobId,
      last_run_at: now.toISOString(),
      last_error: null,
      next_run_at: nextWeeklyRun(search.next_run_at, now),
      updated_at: now.toISOString(),
    },
  );
  await appendJobLog(jobId, {
    source: "worker",
    level: "info",
    event: "job_queued",
    message: "Queued by a weekly search. Only people this product does not have yet are saved.",
    context: { weeklySearchId: search.id },
  });
  return true;
}

/** Called by the worker. Returns how many jobs were queued. */
export async function queueDueWeeklySearches(now = new Date()) {
  if (isLocalTestMode()) {
    return 0;
  }

  let due;

  try {
    due = await supabaseGet(
      TABLE,
      `select=*&enabled=eq.true&next_run_at=lte.${encodeURIComponent(now.toISOString())}&order=next_run_at.asc`,
    );
  } catch (error) {
    if (isMissingTable(error)) {
      return 0;
    }
    throw error;
  }

  let queued = 0;

  for (const search of due) {
    try {
      queued += (await queueRun(search, now)) ? 1 : 0;
    } catch (error) {
      // One broken search must not hold up the others. It stays due and is retried.
      const message = error instanceof Error ? error.message : String(error);

      if (message !== search.last_error) {
        console.error(`[worker] Weekly search ${search.id} could not be queued: ${message}`);
        await supabasePatchRows(TABLE, byId(search.id), { last_error: message });
      }
    }
  }

  return queued;
}
