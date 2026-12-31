import { NextResponse } from "next/server";
import { requireAuthenticatedUser } from "../../../lib/auth-guard";
import { appendJobLog } from "../../../lib/job-logs.js";
import { optionalEnv } from "../../../lib/env.js";
import {
  FOLLOWERS_SEARCH_URL,
  createFollowerScrapeJob,
  getActiveFollowerScrapeJob,
  listFollowerScrapeJobs,
  updateFollowerScrapeJob,
} from "../../../lib/follower-jobs.js";
import { resolveLinkedInCompany } from "../../../lib/linkedin-company.js";
import { salesNavSearchQueryFromUrl } from "../../../lib/salesnav-chunker.js";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";
export const maxDuration = 60;
const DEFAULT_ORG_UNIT_ID = optionalEnv("HEYREACH_ORG_UNIT_ID", "89701");

function looksLikeSingleActiveConstraint(message) {
  return (
    message.includes("follower_scrape_jobs_single_active_idx") ||
    message.includes("duplicate key value") ||
    message.includes("unique constraint")
  );
}

function looksLikeMissingTables(message) {
  return (
    message.includes("follower_scrape_jobs") ||
    message.includes("Leads_autoscrape_followers") ||
    message.includes("Could not find the table")
  );
}

function missingTablesResponse() {
  return NextResponse.json(
    {
      error:
        "Supabase tables for follower scrapes are missing. Run sql/create_follower_scrape_tables.sql first.",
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
    const { items, totalCount, page: currentPage, limit } = await listFollowerScrapeJobs({
      page,
      limit: pageSize,
    });
    const totalPages = totalCount > 0 ? Math.ceil(totalCount / limit) : 1;
    const activeJob = await getActiveFollowerScrapeJob();

    return NextResponse.json({
      ok: true,
      items,
      activeJob,
      activeJobId: activeJob?.id || null,
      followersSearchUrl: FOLLOWERS_SEARCH_URL,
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
    if (error instanceof Error && looksLikeMissingTables(error.message)) {
      return missingTablesResponse();
    }

    return NextResponse.json(
      { error: error instanceof Error ? error.message : "Failed to load follower jobs" },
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

  const searchUrl = String(payload?.searchUrl || "").trim() || FOLLOWERS_SEARCH_URL;
  const companyUrl = String(payload?.companyUrl || "").trim();
  const senderChoice = String(payload?.senderChoice || "").trim();
  const goLoginProfileId = String(payload?.goLoginProfileId || "").trim();
  const goLoginProfileName = String(payload?.goLoginProfileName || "").trim();
  const doNotFunnel = payload?.doNotFunnel === true;
  const manualPosition =
    payload?.manualPosition && typeof payload.manualPosition === "object"
      ? payload.manualPosition
      : null;
  const orgUnitId =
    String(payload?.orgUnitId || DEFAULT_ORG_UNIT_ID).trim() || DEFAULT_ORG_UNIT_ID;

  try {
    salesNavSearchQueryFromUrl(searchUrl);
  } catch (error) {
    return NextResponse.json(
      {
        error:
          error instanceof Error
            ? error.message
            : "Search URL must be a LinkedIn Sales Navigator people search",
      },
      { status: 400 },
    );
  }

  if (!companyUrl) {
    return NextResponse.json({ error: "Company URL is required" }, { status: 400 });
  }

  if (!senderChoice || senderChoice === "random") {
    return NextResponse.json(
      { error: "Select the HeyReach profile whose company followers should be scraped" },
      { status: 400 },
    );
  }

  if (!goLoginProfileId) {
    return NextResponse.json(
      {
        error:
          "Select a GoLogin profile — the job prepares its LinkedIn position before scraping",
      },
      { status: 400 },
    );
  }

  // Resolved server side rather than trusting the client, so the stored URN is
  // always the one that URL actually belongs to.
  let company;

  try {
    company = await resolveLinkedInCompany(companyUrl);
  } catch (error) {
    return NextResponse.json(
      {
        error:
          error instanceof Error
            ? error.message
            : "Could not resolve that LinkedIn company URL",
      },
      { status: 400 },
    );
  }

  const companyName = company.name;
  const companyUrn = company.companyUrn;
  let job = null;

  try {
    job = await createFollowerScrapeJob({
      searchUrl,
      company,
      senderChoice,
      goLoginProfileId,
      goLoginProfileName,
      manualPosition,
      doNotFunnel,
      orgUnitId,
      user,
    });
    await appendJobLog(job.id, {
      source: "api",
      level: "info",
      event: "job_queued",
      message: "Follower scrape job queued from the web app.",
      context: {
        createdByEmail: user?.email || null,
        companyName,
        companyUrn,
        companyUrl: company.linkedinUrl,
        senderChoice,
        goLoginProfileId: goLoginProfileId || null,
        goLoginProfileName: goLoginProfileName || null,
        manualCompanyChange: Boolean(manualPosition?.positionId),
        manualPositionId: manualPosition?.positionId || null,
        doNotFunnel,
        orgUnitId,
        searchUrl,
        usesDefaultSearchUrl: searchUrl === FOLLOWERS_SEARCH_URL,
      },
    });

    return NextResponse.json({ ok: true, job }, { status: 202 });
  } catch (error) {
    if (error instanceof Error && looksLikeMissingTables(error.message)) {
      return missingTablesResponse();
    }

    if (error instanceof Error && looksLikeSingleActiveConstraint(error.message)) {
      return NextResponse.json({ ok: true, job }, { status: 202 });
    }

    if (job?.id) {
      try {
        await updateFollowerScrapeJob(job.id, {
          status: "failed",
          phase: "failed",
          error_message:
            error instanceof Error ? error.message : "Failed to create follower job",
        });
        await appendJobLog(job.id, {
          source: "api",
          level: "error",
          event: "job_queue_failed",
          message: error instanceof Error ? error.message : "Failed to create follower job",
          context: {
            companyName,
            companyUrn,
            companyUrl: company.linkedinUrl,
            senderChoice,
            doNotFunnel,
            orgUnitId,
            searchUrl,
          },
        });
      } catch {
        // Ignore cleanup failures and surface the original error.
      }
    }

    return NextResponse.json(
      { error: error instanceof Error ? error.message : "Failed to create follower job" },
      { status: 400 },
    );
  }
}
