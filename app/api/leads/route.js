import { NextResponse } from "next/server";
import { requireAuthenticatedUser } from "../../../lib/auth-guard";
import {
  LEADS_PAGE_SIZE,
  MAX_LEADS_PER_CHANGE,
  listLeads,
  listTeamEmails,
  readLeadFilters,
  trackLeads,
} from "../../../lib/leads.js";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

function unauthorized() {
  return NextResponse.json({ error: "Unauthorized" }, { status: 401 });
}

function badRequest(error, fallback) {
  return NextResponse.json(
    { error: error instanceof Error ? error.message : fallback },
    { status: 400 },
  );
}

export async function GET(request) {
  if (!(await requireAuthenticatedUser())) {
    return unauthorized();
  }

  const params = new URL(request.url).searchParams;

  try {
    const result = await listLeads({
      ...readLeadFilters(params),
      page: Math.max(1, Math.floor(Number(params.get("page")) || 1)),
    });
    return NextResponse.json({ ok: true, ...result, pageSize: LEADS_PAGE_SIZE });
  } catch (error) {
    return badRequest(error, "Failed to load leads");
  }
}

// Body { personKeys: [...], ownerEmail?: string | null, contacted?: boolean }
export async function PATCH(request) {
  const user = await requireAuthenticatedUser();

  if (!user) {
    return unauthorized();
  }

  const { personKeys, ownerEmail, contacted } = (await request.json().catch(() => null)) || {};

  if (
    !Array.isArray(personKeys) ||
    !personKeys.length ||
    personKeys.length > MAX_LEADS_PER_CHANGE ||
    !personKeys.every((key) => typeof key === "string" && key)
  ) {
    return badRequest(null, `Choose between 1 and ${MAX_LEADS_PER_CHANGE} leads`);
  }

  if (contacted !== undefined && typeof contacted !== "boolean") {
    return badRequest(null, "contacted must be true or false");
  }

  if (ownerEmail === undefined && contacted === undefined) {
    return badRequest(null, "Nothing to change");
  }

  try {
    if (ownerEmail && !(await listTeamEmails()).includes(ownerEmail)) {
      return badRequest(null, "The owner must be someone who can log in to this app");
    }

    await trackLeads(
      personKeys,
      { ownerEmail: ownerEmail === undefined ? undefined : ownerEmail || null, contacted },
      user,
    );
    return NextResponse.json({ ok: true });
  } catch (error) {
    return badRequest(error, "Failed to update leads");
  }
}
