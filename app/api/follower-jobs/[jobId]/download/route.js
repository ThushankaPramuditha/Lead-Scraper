import { NextResponse } from "next/server";
import { requireAuthenticatedUser } from "../../../../../lib/auth-guard";
import { listFollowerLeadExportRowsByBatch } from "../../../../../lib/follower-data.js";
import { getFollowerScrapeJob } from "../../../../../lib/follower-jobs.js";
import { fetchAllLeads } from "../../../../../lib/heyreach";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";
export const maxDuration = 60;

function sanitizeFilenamePart(value) {
  return String(value || "job")
    .trim()
    .replace(/[^a-z0-9]+/gi, "-")
    .replace(/^-+|-+$/g, "")
    .toLowerCase();
}

function normalizeCellValue(value) {
  if (value === null || value === undefined) {
    return "";
  }

  if (typeof value === "object") {
    return JSON.stringify(value);
  }

  return String(value);
}

function escapeCsvCell(value) {
  const normalized = normalizeCellValue(value);

  if (/[",\n\r]/.test(normalized)) {
    return `"${normalized.replaceAll('"', '""')}"`;
  }

  return normalized;
}

function toCsv(rows, columns) {
  const header = columns.join(",");
  const lines = rows.map((row) => columns.map((column) => escapeCsvCell(row[column])).join(","));
  return [header, ...lines].join("\n");
}

function mapBasicLead(lead) {
  const firstName = String(lead?.firstName || "").trim();
  const lastName = String(lead?.lastName || "").trim();

  return {
    first_name: firstName,
    last_name: lastName,
    full_name: [firstName, lastName].filter(Boolean).join(" ").trim(),
    job_title: lead?.position || "",
    company_name: lead?.companyName || "",
    location: lead?.location || "",
    connections:
      lead?.connections === undefined || lead?.connections === null
        ? ""
        : String(lead.connections),
    linkedin_url: lead?.profileUrl || "",
    linkedin_profile_picture_url:
      lead?.profilePictureUrl ||
      lead?.pictureUrl ||
      lead?.profileImageUrl ||
      lead?.photoUrl ||
      "",
  };
}

function basicLeadIdentity(lead, fallback) {
  const stableId =
    lead?.entityUrn ||
    lead?.entityURN ||
    lead?.leadLinkedInId ||
    lead?.linkedInId ||
    lead?.linkedinId;

  if (stableId) {
    return `id:${String(stableId).trim().toLowerCase()}`;
  }

  if (lead?.profileUrl) {
    try {
      const url = new URL(lead.profileUrl);
      return `url:${url.hostname.toLowerCase()}${url.pathname.replace(/\/$/, "").toLowerCase()}`;
    } catch {
      return `url:${String(lead.profileUrl).trim().toLowerCase()}`;
    }
  }

  return fallback;
}

export async function GET(request, context) {
  const user = await requireAuthenticatedUser();

  if (!user) {
    return NextResponse.json({ error: "Unauthorized" }, { status: 401 });
  }

  const params = await Promise.resolve(context?.params);
  const jobId = String(params?.jobId || "").trim();
  const kind = new URL(request.url).searchParams.get("kind");

  if (!jobId) {
    return NextResponse.json({ error: "Job ID is required" }, { status: 400 });
  }

  if (kind !== "basic" && kind !== "enriched") {
    return NextResponse.json(
      { error: "Download kind must be either basic or enriched" },
      { status: 400 },
    );
  }

  try {
    const job = await getFollowerScrapeJob(jobId);

    if (!job) {
      return NextResponse.json({ error: "Job not found" }, { status: 404 });
    }

    let csv;

    if (kind === "basic") {
      if (job.stepCounts?.settle?.status !== "completed") {
        return NextResponse.json(
          { error: "Basic leads are available once the Heyreach scrape is finished" },
          { status: 409 },
        );
      }

      const listIds = Array.isArray(job.stepCounts?.settle?.lists)
        ? job.stepCounts.settle.lists
            .map((item) => String(item?.listId || "").trim())
            .filter(Boolean)
        : [];
      if (!listIds.length && job.listId) {
        listIds.push(String(job.listId));
      }

      if (!listIds.length) {
        return NextResponse.json(
          { error: "This job does not have final Heyreach lists to export" },
          { status: 400 },
        );
      }

      const leadPayloads = await Promise.all(
        listIds.map((listId) => fetchAllLeads({ listId })),
      );
      const seen = new Set();
      const rows = [];

      leadPayloads.forEach((leadPayload, listIndex) => {
        leadPayload.items.forEach((lead, leadIndex) => {
          const identity = basicLeadIdentity(lead, `anonymous:${listIndex}:${leadIndex}`);

          if (!seen.has(identity)) {
            seen.add(identity);
            rows.push(mapBasicLead(lead));
          }
        });
      });
      const columns = [
        "first_name",
        "last_name",
        "full_name",
        "job_title",
        "company_name",
        "location",
        "connections",
        "linkedin_url",
        "linkedin_profile_picture_url",
      ];
      csv = toCsv(rows, columns);
    } else {
      if (job.status !== "completed") {
        return NextResponse.json(
          { error: "Enriched leads are available after the job is completed" },
          { status: 409 },
        );
      }

      const rows = await listFollowerLeadExportRowsByBatch(jobId, {
        doNotFunnel: job.doNotFunnel,
      });

      if (!rows.length) {
        return NextResponse.json(
          { error: "No enriched leads were saved for this job" },
          { status: 404 },
        );
      }

      csv = toCsv(rows, Object.keys(rows[0]));
    }

    const filename = `followers-${sanitizeFilenamePart(job.companyName)}-${sanitizeFilenamePart(
      job.id,
    )}-${kind}-leads.csv`;

    return new NextResponse(csv, {
      headers: {
        "Content-Type": "text/csv; charset=utf-8",
        "Content-Disposition": `attachment; filename="${filename}"`,
        "Cache-Control": "no-store",
      },
    });
  } catch (error) {
    return NextResponse.json(
      { error: error instanceof Error ? error.message : "Failed to download leads" },
      { status: 400 },
    );
  }
}
