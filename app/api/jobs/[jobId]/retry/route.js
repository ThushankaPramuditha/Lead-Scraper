import { NextResponse } from "next/server";
import { requireAuthenticatedUser } from "../../../../../lib/auth-guard";
import { appendJobLog } from "../../../../../lib/job-logs.js";
import { queueFailedEnrichments, retryScrapeJob } from "../../../../../lib/jobs.js";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";
export const maxDuration = 60;

// Body { "failedEnrichmentsOnly": true } re-runs only failed profiles of a
// completed job. Without it, a failed or stopped job continues where it ended.
export async function POST(request, context) {
  const user = await requireAuthenticatedUser();

  if (!user) {
    return NextResponse.json({ error: "Unauthorized" }, { status: 401 });
  }

  const params = await Promise.resolve(context?.params);
  const jobId = String(params?.jobId || "").trim();

  if (!jobId) {
    return NextResponse.json({ error: "Job ID is required" }, { status: 400 });
  }

  const payload = await request.json().catch(() => null);
  const failedEnrichmentsOnly = payload?.failedEnrichmentsOnly === true;

  try {
    const job = failedEnrichmentsOnly
      ? await queueFailedEnrichments(jobId)
      : await retryScrapeJob(jobId);

    if (!job) {
      return NextResponse.json({ error: "Job not found" }, { status: 404 });
    }

    await appendJobLog(jobId, {
      source: "api",
      level: "info",
      event: "job_retry_requested",
      message: failedEnrichmentsOnly
        ? "A user re-queued the failed enrichments."
        : "A user re-queued the scrape job.",
      context: {
        retriedByEmail: user?.email || null,
        retryCount: job.stats?.retryCount || 0,
        keptListCount: job.stats?.chunkLists?.length || 0,
      },
    });

    return NextResponse.json({ ok: true, job });
  } catch (error) {
    return NextResponse.json(
      { error: error instanceof Error ? error.message : "Failed to retry job" },
      { status: 409 },
    );
  }
}
