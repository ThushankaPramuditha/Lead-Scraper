import { NextResponse } from "next/server";
import { requireAuthenticatedUser } from "../../../lib/auth-guard";
import { appendJobLog } from "../../../lib/job-logs.js";
import { optionalEnv } from "../../../lib/env.js";
import {
  PRODUCT_COLOR_YELLOW,
  normalizeProductColor,
} from "../../../lib/data.js";
import {
  createScrapeJob,
  getActiveScrapeJob,
  listScrapeJobs,
  updateScrapeJob,
} from "../../../lib/jobs";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";
export const maxDuration = 60;
const DEFAULT_ORG_UNIT_ID = optionalEnv("HEYREACH_ORG_UNIT_ID", "89701");

function looksLikeSingleActiveConstraint(message) {
  return (
    message.includes("scrape_jobs_single_active_idx") ||
    message.includes("duplicate key value") ||
    message.includes("unique constraint")
  );
}

function looksLikeMissingJobsTable(message) {
  return (
    message.includes("Supabase GET scrape_jobs failed with HTTP 404") ||
    message.includes("/rest/v1/scrape_jobs") ||
    message.includes("Could not find the table")
  );
}

function missingJobsTableResponse() {
  return NextResponse.json(
    {
      error:
        "Supabase table scrape_jobs is missing. Run sql/create_scrape_jobs_table.sql first.",
    },
    { status: 503 },
  );
}

function parsePositiveInteger(value, fallback) {
  const parsed = Number(value);

  if (!Number.isFinite(parsed) || parsed <= 0) {
    return fallback;
  }

  return Math.floor(parsed);
}

export async function GET(request) {
  const user = await requireAuthenticatedUser();

  if (!user) {
    return NextResponse.json({ error: "Unauthorized" }, { status: 401 });
  }

  try {
    const page = parsePositiveInteger(request.nextUrl.searchParams.get("page"), 1);
    const pageSize = parsePositiveInteger(
      request.nextUrl.searchParams.get("pageSize") ||
        request.nextUrl.searchParams.get("limit"),
      12,
    );
    const { items, totalCount, page: currentPage, limit } = await listScrapeJobs({
      page,
      limit: pageSize,
    });
    const totalPages = totalCount > 0 ? Math.ceil(totalCount / limit) : 1;
    const activeJob = await getActiveScrapeJob();

    return NextResponse.json({
      ok: true,
      items,
      activeJob,
      activeJobId: activeJob?.id || null,
      pagination: {
        page: currentPage,
        pageSize: limit,
        totalCount,
        totalPages,
        hasNextPage: currentPage < totalPages,
        hasPreviousPage: currentPage > 1,
      },
    });
  } catch (error) {
    if (error instanceof Error && looksLikeMissingJobsTable(error.message)) {
      return missingJobsTableResponse();
    }

    return NextResponse.json(
      { error: error instanceof Error ? error.message : "Failed to load jobs" },
      { status: 400 },
    );
  }
}

export async function POST(request) {
  const user = await requireAuthenticatedUser();

  if (!user) {
    return NextResponse.json({ error: "Unauthorized" }, { status: 401 });
  }

  let payload;

  try {
    payload = await request.json();
  } catch {
    return NextResponse.json({ error: "Request body must be valid JSON" }, { status: 400 });
  }

  const searchUrl = String(payload?.searchUrl || "").trim();
  const productId = String(payload?.productId || "").trim();
  const productName = String(payload?.productName || "").trim();
  const peeranalystLink = String(payload?.peeranalystLink || "").trim();
  const productColor = normalizeProductColor(payload?.productColor);
  const doNotFunnel = payload?.doNotFunnel === true;
  const chunkSalesNav = payload?.chunkSalesNav === true;
  const goLoginProfileId = String(payload?.goLoginProfileId || "").trim();
  const goLoginProfileName = String(payload?.goLoginProfileName || "").trim();
  const senderChoice = String(payload?.senderChoice || "random").trim() || "random";
  const orgUnitId = String(payload?.orgUnitId || DEFAULT_ORG_UNIT_ID).trim() || DEFAULT_ORG_UNIT_ID;

  if (!searchUrl) {
    return NextResponse.json({ error: "Search URL is required" }, { status: 400 });
  }

  if (!productId) {
    return NextResponse.json({ error: "Product ID is required" }, { status: 400 });
  }

  if (productColor === PRODUCT_COLOR_YELLOW && !productName) {
    return NextResponse.json({ error: "Product name is required" }, { status: 400 });
  }

  if (productColor === PRODUCT_COLOR_YELLOW && !peeranalystLink) {
    return NextResponse.json({ error: "PeerAnalyst link is required" }, { status: 400 });
  }

  if (chunkSalesNav && !goLoginProfileId) {
    return NextResponse.json(
      { error: "A GoLogin profile is required to chunk a Sales Navigator search" },
      { status: 400 },
    );
  }

  let job = null;

  try {
    job = await createScrapeJob({
      searchUrl,
      productId,
      productName,
      peeranalystLink,
      productColor,
      chunkSalesNav,
      goLoginProfileId,
      goLoginProfileName,
      doNotFunnel,
      senderChoice,
      orgUnitId,
      user,
    });
    await appendJobLog(job.id, {
      source: "api",
      level: "info",
      event: "job_queued",
      message: "Scrape job queued from the web app.",
      context: {
        createdByEmail: user?.email || null,
        productColor,
        productId,
        productName: productColor === PRODUCT_COLOR_YELLOW ? productName : null,
        doNotFunnel,
        senderChoice,
        orgUnitId,
        searchUrl,
        chunkSalesNav,
        goLoginProfileId: chunkSalesNav ? goLoginProfileId : null,
        goLoginProfileName: chunkSalesNav ? goLoginProfileName : null,
      },
    });

    return NextResponse.json(
      {
        ok: true,
        job,
      },
      { status: 202 },
    );
  } catch (error) {
    if (error instanceof Error && looksLikeMissingJobsTable(error.message)) {
      return missingJobsTableResponse();
    }

    if (error instanceof Error && looksLikeSingleActiveConstraint(error.message)) {
      return NextResponse.json(
        {
          ok: true,
          job,
        },
        { status: 202 },
      );
    }

    if (job?.id) {
      try {
        await updateScrapeJob(job.id, {
          status: "failed",
          phase: "failed",
          error_message:
            error instanceof Error ? error.message : "Failed to create job",
        });

        await appendJobLog(job.id, {
          source: "api",
          level: "error",
          event: "job_queue_failed",
          message: error instanceof Error ? error.message : "Failed to create job",
          context: {
            productId,
            productColor,
            productName: productColor === PRODUCT_COLOR_YELLOW ? productName : null,
            doNotFunnel,
            senderChoice,
            orgUnitId,
            searchUrl,
            chunkSalesNav,
            goLoginProfileId: chunkSalesNav ? goLoginProfileId : null,
          },
        });
      } catch {
        // Ignore cleanup failures and surface the original error.
      }
    }

    return NextResponse.json(
      { error: error instanceof Error ? error.message : "Failed to create job" },
      { status: 400 },
    );
  }
}
