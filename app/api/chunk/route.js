import { NextResponse } from "next/server";
import { requireAuthenticatedUser } from "../../../lib/auth-guard";
import { optionalEnv } from "../../../lib/env.js";
import { captureGoLoginSalesNavSession } from "../../../lib/gologin-salesnav.js";
import {
  DEFAULT_SALESNAV_CHUNK_LIMIT,
  chunkSalesNavigatorSearch,
  salesNavSearchQueryFromUrl,
} from "../../../lib/salesnav-chunker.js";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";
// Launching a GoLogin browser and recursively probing Sales Navigator can take
// several minutes for very large searches.
export const maxDuration = 900;

const configuredLimit = Number(
  optionalEnv("FOLLOWER_SALESNAV_CHUNK_LIMIT", String(DEFAULT_SALESNAV_CHUNK_LIMIT)),
);
const chunkLimit =
  Number.isFinite(configuredLimit) && configuredLimit > 0
    ? Math.floor(configuredLimit)
    : DEFAULT_SALESNAV_CHUNK_LIMIT;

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
  const goLoginProfileId = String(payload?.goLoginProfileId || "").trim();
  const goLoginProfileName = String(payload?.goLoginProfileName || "").trim();

  if (!searchUrl) {
    return NextResponse.json({ error: "A Sales Navigator URL is required" }, { status: 400 });
  }

  if (!goLoginProfileId) {
    return NextResponse.json({ error: "Select a GoLogin profile first" }, { status: 400 });
  }

  try {
    // Fail before launching a browser when the pasted URL is not a supported
    // Sales Navigator people-search URL.
    salesNavSearchQueryFromUrl(searchUrl);

    const session = await captureGoLoginSalesNavSession({
      goLoginProfileId,
      searchUrl,
    });
    const manifest = await chunkSalesNavigatorSearch({
      searchUrl,
      session,
      limit: chunkLimit,
      delayMs: 2000,
      maxRequests: 120,
      maxDepth: 40,
      maxCandidates: 7,
      useCategoricalHeadcount: false,
      lazyComplementSplits: false,
      peelComplementSplits: true,
      requireCompleteCoverage: true,
    });

    return NextResponse.json({
      ok: true,
      generatedAt: new Date().toISOString(),
      goLoginProfile: {
        id: goLoginProfileId,
        name: goLoginProfileName || null,
      },
      ...manifest,
    });
  } catch (error) {
    return NextResponse.json(
      {
        error:
          error instanceof Error
            ? error.message
            : "Failed to analyze the Sales Navigator search",
      },
      { status: 400 },
    );
  }
}
