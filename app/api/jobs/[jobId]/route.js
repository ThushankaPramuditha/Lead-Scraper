import { NextResponse } from "next/server";
import { requireAuthenticatedUser } from "../../../../lib/auth-guard";
import { appendJobLog } from "../../../../lib/job-logs.js";
import { isWaitingJobStatus } from "../../../../lib/job-queue-mode.js";
import {
  finishReenrichment,
  getScrapeJob,
  isReenrichmentPending,
  updateScrapeJob,
} from "../../../../lib/jobs";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";
export const maxDuration = 60;

export async function DELETE(_request, context) {
  const user = await requireAuthenticatedUser();

  if (!user) {
    return NextResponse.json({ error: "Unauthorized" }, { status: 401 });
  }

  const params = await Promise.resolve(context?.params);
  const jobId = String(params?.jobId || "").trim();

  if (!jobId) {
    return NextResponse.json({ error: "Job ID is required" }, { status: 400 });
  }

  const job = await getScrapeJob(jobId);

  if (!job) {
    return NextResponse.json({ error: "Job not found" }, { status: 404 });
  }

  if (!isWaitingJobStatus(job.status) && job.status !== "running") {
    return NextResponse.json(
      { error: "Only queued or running jobs can be stopped" },
      { status: 409 },
    );
  }

  try {
    if (isReenrichmentPending(job) && isWaitingJobStatus(job.status)) {
      // The scrape itself is finished; only the queued re-run is dropped.
      return NextResponse.json({
        ok: true,
        job: await finishReenrichment(job, { status: "cancelled" }),
      });
    }

    const updated = await updateScrapeJob(jobId, {
      status: "cancelled",
      phase: "cancelled",
      error_message: null,
      webhook_status: "cancelled",
      step_counts: {
        ...(job.stepCounts || {}),
        webhook: {
          status: "cancelled",
        },
      },
    });
    await appendJobLog(jobId, {
      source: "api",
      level: "warn",
      event: "job_cancel_requested",
      message: "A user cancelled the scrape job.",
      context: {
        cancelledByEmail: user?.email || null,
        previousStatus: job.status,
        previousPhase: job.phase,
      },
    });

    return NextResponse.json({
      ok: true,
      job: updated,
    });
  } catch (error) {
    return NextResponse.json(
      { error: error instanceof Error ? error.message : "Failed to stop job" },
      { status: 400 },
    );
  }
}
