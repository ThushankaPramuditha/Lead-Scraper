import { NextResponse } from "next/server";
import { requireAuthenticatedUser } from "../../../lib/auth-guard";
import { loadGoLoginProfiles } from "../../../lib/gologin.js";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";
export const maxDuration = 60;

export async function GET() {
  const user = await requireAuthenticatedUser();

  if (!user) {
    return NextResponse.json({ error: "Unauthorized" }, { status: 401 });
  }

  try {
    const data = await loadGoLoginProfiles();
    return NextResponse.json({ ok: true, ...data });
  } catch (error) {
    return NextResponse.json(
      {
        error:
          error instanceof Error ? error.message : "Failed to load GoLogin profiles",
      },
      { status: 400 },
    );
  }
}
