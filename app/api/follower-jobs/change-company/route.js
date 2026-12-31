import { NextResponse } from "next/server";
import { requireAuthenticatedUser } from "../../../../lib/auth-guard";
import { resolveLinkedInCompany } from "../../../../lib/linkedin-company.js";
import {
  POSITION_HEADLINE,
  POSITION_TITLE,
  addCurrentPosition,
} from "../../../../lib/gologin-position.js";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";
// Opening the GoLogin cloud browser and writing the position takes ~40s.
export const maxDuration = 300;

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

  const companyUrl = String(payload?.companyUrl || "").trim();
  const goLoginProfileId = String(payload?.goLoginProfileId || "").trim();
  const goLoginProfileName = String(payload?.goLoginProfileName || "").trim();

  if (!companyUrl) {
    return NextResponse.json({ error: "Company URL is required" }, { status: 400 });
  }

  if (!goLoginProfileId) {
    return NextResponse.json({ error: "Select a GoLogin profile first" }, { status: 400 });
  }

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

  try {
    const result = await addCurrentPosition({
      goLoginProfileId,
      companyId: company.companyUrn,
      companyName: company.name,
      submit: true,
    });

    return NextResponse.json({
      ok: true,
      company,
      goLoginProfileId,
      goLoginProfileName: goLoginProfileName || null,
      position: {
        positionId: result.positionId,
        positionIdSource: result.positionIdSource,
        positionIndex: result.positionIndex,
        isPrimaryPosition: result.isPrimaryPosition,
        vanityName: result.vanityName,
        linkedinProfileId: result.linkedinProfileId,
        title: POSITION_TITLE,
        headline: POSITION_HEADLINE,
        startYear: result.start?.year ?? null,
        startMonth: result.start?.month ?? null,
        changedAt: new Date().toISOString(),
        changedByEmail: user?.email || null,
      },
    });
  } catch (error) {
    return NextResponse.json(
      {
        error:
          error instanceof Error ? error.message : "Failed to change the company",
      },
      { status: 400 },
    );
  }
}
