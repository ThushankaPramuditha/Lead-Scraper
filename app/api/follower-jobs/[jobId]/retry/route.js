import { NextResponse } from "next/server";
import { requireAuthenticatedUser } from "../../../../../lib/auth-guard";
import { appendJobLog } from "../../../../../lib/job-logs.js";
import {
  getFollowerScrapeJob,
  retryFollowerScrapeJob,
} from "../../../../../lib/follower-jobs.js";
import { canSkipPositionSetup } from "../../../../../lib/follower-position.js";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";
export const maxDuration = 60;

export async function POST(_request, context) {
  const user = await requireAuthenticatedUser();

  if (!user) {
    return NextResponse.json({ error: "Unauthorized" }, { status: 401 });
  }

  const params = await Promise.resolve(context?.params);
  const jobId = String(params?.jobId || "").trim();

  if (!jobId) {
    return NextResponse.json({ error: "Job ID is required" }, { status: 400 });
  }

  const existing = await getFollowerScrapeJob(jobId);

  if (!existing) {
    return NextResponse.json({ error: "Job not found" }, { status: 404 });
  }

  try {
    const job = await retryFollowerScrapeJob(jobId);
    const skippedPosition = canSkipPositionSetup(existing.stepCounts);
    const reusedList =
      existing.stepCounts?.settle?.status === "completed" && Boolean(existing.listId);

    await appendJobLog(jobId, {
      source: "api",
      level: "info",
      event: "job_retry_requested",
      message: "A user re-queued the follower scrape job.",
      context: {
        retriedByEmail: user?.email || null,
        previousStatus: existing.status,
        previousError: existing.errorMessage || null,
        skippedPositionStep: skippedPosition,
        reusedListId: reusedList ? existing.listId : null,
        retryCount: job?.retryCount ?? null,
      },
    });

    return NextResponse.json({
      ok: true,
      job,
      skippedPosition,
      reusedListId: reusedList ? existing.listId : null,
    });
  } catch (error) {
    return NextResponse.json(
      { error: error instanceof Error ? error.message : "Failed to retry job" },
      { status: 409 },
    );
  }
}
