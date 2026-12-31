import { NextResponse } from "next/server";
import { requireAuthenticatedUser } from "../../../../../lib/auth-guard";
import { listLeadRowsByBatch } from "../../../../../lib/data";
import { getScrapeJob } from "../../../../../lib/jobs";
import { fetchAllLeads } from "../../../../../lib/heyreach";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";
export const maxDuration = 60;

const FINISHED_STATUSES = new Set(["completed", "failed", "cancelled"]);

function leadKey(lead) {
  return lead.linkedinUrl || `${lead.fullName || "Unknown"}::${lead.jobTitle || ""}`;
}

function mapHeyreachLead(lead, index) {
  return {
    id: `heyreach-${index}`,
    fullName:
      [lead.firstName, lead.lastName].filter(Boolean).join(" ").trim() || "Unknown",
    jobTitle: lead.position || null,
    linkedinUrl: lead.profileUrl || null,
    imageUrl:
      lead.profilePictureUrl ||
      lead.pictureUrl ||
      lead.profileImageUrl ||
      lead.photoUrl ||
      null,
    status: "queued",
    leadScore: null,
  };
}

export async function GET(_request, context) {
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
    const job = await getScrapeJob(jobId);

    if (!job) {
      return NextResponse.json({ error: "Job not found" }, { status: 404 });
    }

    const savedItems = await listLeadRowsByBatch(jobId, {
      productColor: job.productColor,
      doNotFunnel: job.doNotFunnel,
      // This list is polled while a job runs, so the comparison waits until it ends.
      searchUrl: FINISHED_STATUSES.has(job.status) ? job.searchUrl : null,
    });
    const currentBatch =
      job.stepCounts?.enrichment?.currentBatchLeads?.map((lead, index) => ({
        id: `current-${index}`,
        fullName: lead.leadName || "Unknown",
        jobTitle: lead.jobTitle || null,
        linkedinUrl: lead.linkedinUrl || null,
        imageUrl: lead.imageUrl || null,
        status: "running",
        leadScore: null,
      })) || [];
    const fetchedItems = job.listId
      ? (await fetchAllLeads({ listId: job.listId, limit: 1000 })).items.map((lead, index) =>
          mapHeyreachLead(lead, index),
        )
      : [];
    const savedByKey = new Map(savedItems.map((lead) => [leadKey(lead), lead]));
    const currentByKey = new Map(currentBatch.map((lead) => [leadKey(lead), lead]));
    const merged = fetchedItems.map((lead) => {
      const key = leadKey(lead);

      if (currentByKey.has(key)) {
        return {
          ...lead,
          ...currentByKey.get(key),
          status: "running",
        };
      }

      if (savedByKey.has(key)) {
        return {
          ...lead,
          ...savedByKey.get(key),
        };
      }

      // Everything in a finished job was saved, except people it already had.
      return job.status === "completed" ? { ...lead, status: "already_had" } : lead;
    });
    const mergedKeys = new Set(merged.map((lead) => leadKey(lead)));
    const leftovers = [...currentBatch, ...savedItems].filter((lead) => !mergedKeys.has(leadKey(lead)));

    return NextResponse.json({
      ok: true,
      items: [...merged, ...leftovers],
    });
  } catch (error) {
    return NextResponse.json(
      { error: error instanceof Error ? error.message : "Failed to load job leads" },
      { status: 400 },
    );
  }
}
