import { NextResponse } from "next/server";
import { requireAuthenticatedUser } from "../../../../../lib/auth-guard.js";
import { listJobLogs } from "../../../../../lib/job-logs.js";
import { getFollowerScrapeJob } from "../../../../../lib/follower-jobs.js";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";
export const maxDuration = 60;

export async function GET(request, context) {
  const user = await requireAuthenticatedUser();

  if (!user) {
    return NextResponse.json({ error: "Unauthorized" }, { status: 401 });
  }

  const params = await Promise.resolve(context?.params);
  const jobId = String(params?.jobId || "").trim();

  if (!jobId) {
    return NextResponse.json({ error: "Job ID is required" }, { status: 400 });
  }

  try {
    const job = await getFollowerScrapeJob(jobId);

    if (!job) {
      return NextResponse.json({ error: "Job not found" }, { status: 404 });
    }

    const limit = Number(request.nextUrl.searchParams.get("limit") || 500);
    const items = await listJobLogs(jobId, { limit });

    return NextResponse.json({ ok: true, items });
  } catch (error) {
    return NextResponse.json(
      { error: error instanceof Error ? error.message : "Failed to load job logs" },
      { status: 400 },
    );
  }
}
