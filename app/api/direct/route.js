import { NextResponse } from "next/server";
import { directRoute } from "../../../lib/direct-api.js";
import { overview } from "../../../lib/salesnav-runs.js";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

export const GET = directRoute(
  async () => NextResponse.json({ ok: true, ...(await overview()) }),
  "Failed to load the searches",
);
