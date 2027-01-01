import { NextResponse } from "next/server";
import { directRoute } from "../../../../lib/direct-api.js";
import { RunRequestError, isSearchKey, startSearch } from "../../../../lib/salesnav-runs.js";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

// Body { searchUrl, name, maxLeads, parallel } starts a search; { key } continues one.
export const POST = directRoute(async ({ request, user }) => {
  const payload = await request.json().catch(() => null);

  if (payload?.key !== undefined && !isSearchKey(payload.key)) {
    throw new RunRequestError("Search not found", 404);
  }

  const key = await startSearch({
    key: payload?.key,
    searchUrl: String(payload?.searchUrl || "").trim(),
    name: String(payload?.name || ""),
    maxLeads: payload?.maxLeads || null,
    parallel: payload?.parallel ?? 3,
    userEmail: user.email || null,
  });
  return NextResponse.json({ ok: true, key }, { status: 202 });
}, "Failed to start the search");
