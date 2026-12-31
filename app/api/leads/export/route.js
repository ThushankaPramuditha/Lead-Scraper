import { NextResponse } from "next/server";
import { requireAuthenticatedUser } from "../../../../lib/auth-guard";
import { exportLeadsCsv, readLeadFilters } from "../../../../lib/leads.js";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";
export const maxDuration = 60;

export async function GET(request) {
  if (!(await requireAuthenticatedUser())) {
    return NextResponse.json({ error: "Unauthorized" }, { status: 401 });
  }

  try {
    const { csv, count } = await exportLeadsCsv(readLeadFilters(new URL(request.url).searchParams));
    const day = new Date().toISOString().slice(0, 10);

    return new NextResponse(csv, {
      headers: {
        "Content-Type": "text/csv; charset=utf-8",
        "Content-Disposition": `attachment; filename="leads-${day}.csv"`,
        "Cache-Control": "no-store",
        "X-Lead-Count": String(count),
      },
    });
  } catch (error) {
    return NextResponse.json(
      { error: error instanceof Error ? error.message : "Failed to download leads" },
      { status: 400 },
    );
  }
}
