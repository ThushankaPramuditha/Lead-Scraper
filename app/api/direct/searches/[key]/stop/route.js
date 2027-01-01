import { NextResponse } from "next/server";
import { directRoute } from "../../../../../../lib/direct-api.js";
import { RunRequestError, isSearchKey, stopSearch } from "../../../../../../lib/salesnav-runs.js";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

export const POST = directRoute(async ({ params }) => {
  if (!isSearchKey(params.key)) {
    throw new RunRequestError("Search not found", 404);
  }
  await stopSearch(params.key);
  return NextResponse.json({ ok: true });
}, "Failed to stop the search");
