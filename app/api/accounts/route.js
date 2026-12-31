import { NextResponse } from "next/server";
import { requireAuthenticatedUser } from "../../../lib/auth-guard";
import { ensureAccessToken, loadValidAccounts } from "../../../lib/heyreach";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

export async function GET() {
  const user = await requireAuthenticatedUser();

  if (!user) {
    return NextResponse.json({ error: "Unauthorized" }, { status: 401 });
  }

  try {
    const token = await ensureAccessToken();
    const data = await loadValidAccounts({ token });
    return NextResponse.json(data);
  } catch (error) {
    return NextResponse.json(
      { error: error instanceof Error ? error.message : "Failed to load accounts" },
      { status: 400 },
    );
  }
}
