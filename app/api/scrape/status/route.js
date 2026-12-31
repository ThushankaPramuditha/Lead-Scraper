import { NextResponse } from "next/server";
import { requireAuthenticatedUser } from "../../../../lib/auth-guard";
import { fetchList } from "../../../../lib/heyreach";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";
export const maxDuration = 60;

export async function GET(request) {
  const user = await requireAuthenticatedUser();

  if (!user) {
    return NextResponse.json({ error: "Unauthorized" }, { status: 401 });
  }

  const listId = request.nextUrl.searchParams.get("listId") || "";

  if (!listId.trim()) {
    return NextResponse.json({ error: "listId is required" }, { status: 400 });
  }

  try {
    const response = await fetchList({
      listId: listId.trim(),
      offset: 0,
      limit: 10,
    });

    return NextResponse.json({
      ok: true,
      listId: String(listId),
      count: Number(response.totalCount || 0),
    });
  } catch (error) {
    return NextResponse.json(
      { error: error instanceof Error ? error.message : "Failed to check status" },
      { status: 400 },
    );
  }
}
