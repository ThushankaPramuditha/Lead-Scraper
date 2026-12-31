import { NextResponse } from "next/server";
import { requireAuthenticatedUser } from "../../../../../lib/auth-guard";
import { listLeadExportRowsByBatch } from "../../../../../lib/data";
import { getScrapeJob } from "../../../../../lib/jobs";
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
      lead?.connections === undefined || lead?.connections === null ? "" : String(lead.connections),
    linkedin_url: lead?.profileUrl || "",
    linkedin_profile_picture_url:
      lead?.profilePictureUrl || lead?.pictureUrl || lead?.profileImageUrl || lead?.photoUrl || "",
  };
}

function basicLeadKey(lead, fallback) {
  return (
    lead?.entityUrn ||
    lead?.entityURN ||
    lead?.leadLinkedInId ||
    lead?.linkedInId ||
    lead?.linkedinId ||
    lead?.profileUrl ||
    fallback
  );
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
    const job = await getScrapeJob(jobId);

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
        ? job.stepCounts.settle.lists.map((item) => item?.listId).filter(Boolean)
        : job.listId
          ? [job.listId]
          : [];

      if (!listIds.length) {
        return NextResponse.json(
          { error: "This job does not have a final Heyreach list to export" },
          { status: 400 },
        );
      }

      const seen = new Set();
      const rows = [];

      for (const listId of listIds) {
        const leadPayload = await fetchAllLeads({ listId });
        leadPayload.items.forEach((lead, index) => {
          const key = String(basicLeadKey(lead, `${listId}:${index}`)).toLocaleLowerCase();

          if (!seen.has(key)) {
            seen.add(key);
            rows.push(mapBasicLead(lead));
          }
        });
      }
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

      const rows = await listLeadExportRowsByBatch(jobId, {
        productColor: job.productColor,
        doNotFunnel: job.doNotFunnel,
        searchUrl: job.searchUrl,
      });

      if (!rows.length) {
        return NextResponse.json(
          { error: "No enriched leads were saved for this job" },
          { status: 404 },
        );
      }

      csv = toCsv(rows, Object.keys(rows[0]));
    }

    const filename = `${sanitizeFilenamePart(job.productName)}-${sanitizeFilenamePart(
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
