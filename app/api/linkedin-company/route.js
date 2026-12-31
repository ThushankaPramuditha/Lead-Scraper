import { NextResponse } from "next/server";
import { requireAuthenticatedUser } from "../../../lib/auth-guard";
import { resolveLinkedInCompany } from "../../../lib/linkedin-company.js";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";
export const maxDuration = 60;

export async function GET(request) {
  const user = await requireAuthenticatedUser();

  if (!user) {
    return NextResponse.json({ error: "Unauthorized" }, { status: 401 });
  }

  const companyUrl = String(request.nextUrl.searchParams.get("url") || "").trim();

  if (!companyUrl) {
    return NextResponse.json({ error: "Company URL is required" }, { status: 400 });
  }

  try {
    const company = await resolveLinkedInCompany(companyUrl);

    return NextResponse.json({ ok: true, company });
  } catch (error) {
    const status = Number(error?.status);

    return NextResponse.json(
      {
        error: error instanceof Error ? error.message : "Failed to resolve the company",
      },
      {
        status:
          Number.isFinite(status) && status >= 400 && status < 500 ? status : 400,
      },
    );
  }
}
