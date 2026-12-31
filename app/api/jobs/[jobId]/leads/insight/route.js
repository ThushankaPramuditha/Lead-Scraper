import { NextResponse } from "next/server";
import { requireAuthenticatedUser } from "../../../../../../lib/auth-guard";
import { getLeadInsight } from "../../../../../../lib/data";
import { getScrapeJob } from "../../../../../../lib/jobs";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

export async function GET(request, context) {
  const user = await requireAuthenticatedUser();

  if (!user) {
    return NextResponse.json({ error: "Unauthorized" }, { status: 401 });
  }

  const params = await Promise.resolve(context?.params);
  const jobId = String(params?.jobId || "").trim();
  const search = new URL(request.url).searchParams;
  const id = search.get("id") || "";
  const geography = search.get("geography");

  if (!jobId || !/^\d+$/.test(id) || !["premium", "nonPremium"].includes(geography)) {
    return NextResponse.json({ error: "A job and a saved lead are required" }, { status: 400 });
  }

  try {
    const job = await getScrapeJob(jobId);
    const insight = job
      ? await getLeadInsight(jobId, {
          id,
          geography,
          searchUrl: job.searchUrl,
          productColor: job.productColor,
          doNotFunnel: job.doNotFunnel,
        })
      : null;

    return insight
      ? NextResponse.json({ ok: true, insight })
      : NextResponse.json({ error: "Lead not found" }, { status: 404 });
  } catch (error) {
    return NextResponse.json(
      { error: error instanceof Error ? error.message : "Failed to load the lead" },
      { status: 400 },
    );
  }
}
