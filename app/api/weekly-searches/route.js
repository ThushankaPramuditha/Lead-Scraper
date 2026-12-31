import { NextResponse } from "next/server";
import { requireAuthenticatedUser } from "../../../lib/auth-guard";
import { createWeeklySearch, listWeeklySearches } from "../../../lib/weekly-searches.js";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

function errorResponse(error, fallback) {
  return NextResponse.json(
    { error: error instanceof Error ? error.message : fallback },
    { status: 400 },
  );
}

export async function GET() {
  if (!(await requireAuthenticatedUser())) {
    return NextResponse.json({ error: "Unauthorized" }, { status: 401 });
  }

  try {
    return NextResponse.json({ ok: true, items: await listWeeklySearches() });
  } catch (error) {
    return errorResponse(error, "Failed to load weekly searches");
  }
}

// Body { "jobId": "..." } repeats the search of that job.
export async function POST(request) {
  const user = await requireAuthenticatedUser();

  if (!user) {
    return NextResponse.json({ error: "Unauthorized" }, { status: 401 });
  }

  const payload = await request.json().catch(() => null);
  const jobId = String(payload?.jobId || "").trim();

  if (!jobId) {
    return NextResponse.json({ error: "Job ID is required" }, { status: 400 });
  }

  try {
    const search = await createWeeklySearch(jobId, user);
    return search
      ? NextResponse.json({ ok: true, search }, { status: 201 })
      : NextResponse.json({ error: "Job not found" }, { status: 404 });
  } catch (error) {
    return errorResponse(error, "Failed to repeat this search");
  }
}
