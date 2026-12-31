import { NextResponse } from "next/server";
import { requireAuthenticatedUser } from "../../../../lib/auth-guard";
import { changeWeeklySearch, deleteWeeklySearch } from "../../../../lib/weekly-searches.js";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

const ACTIONS = ["pause", "resume", "run-now"];

async function readSearchId(context) {
  const params = await Promise.resolve(context?.params);
  return String(params?.searchId || "").trim();
}

function errorResponse(error, fallback) {
  return NextResponse.json(
    { error: error instanceof Error ? error.message : fallback },
    { status: 400 },
  );
}

export async function PATCH(request, context) {
  if (!(await requireAuthenticatedUser())) {
    return NextResponse.json({ error: "Unauthorized" }, { status: 401 });
  }

  const payload = await request.json().catch(() => null);

  if (!ACTIONS.includes(payload?.action)) {
    return NextResponse.json(
      { error: `Action must be one of: ${ACTIONS.join(", ")}` },
      { status: 400 },
    );
  }

  try {
    const search = await changeWeeklySearch(await readSearchId(context), payload.action);
    return search
      ? NextResponse.json({ ok: true, search })
      : NextResponse.json({ error: "Weekly search not found" }, { status: 404 });
  } catch (error) {
    return errorResponse(error, "Failed to change the weekly search");
  }
}

export async function DELETE(_request, context) {
  if (!(await requireAuthenticatedUser())) {
    return NextResponse.json({ error: "Unauthorized" }, { status: 401 });
  }

  try {
    await deleteWeeklySearch(await readSearchId(context));
    return NextResponse.json({ ok: true });
  } catch (error) {
    return errorResponse(error, "Failed to remove the weekly search");
  }
}
