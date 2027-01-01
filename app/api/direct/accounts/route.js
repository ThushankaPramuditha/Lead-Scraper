import { NextResponse } from "next/server";
import { directRoute } from "../../../../lib/direct-api.js";
import { loadGoLoginProfiles } from "../../../../lib/gologin.js";
import { openAccounts } from "../../../../lib/salesnav-accounts.js";
import { MAX_DAILY_LIMIT, MIN_DAILY_LIMIT } from "../../../../lib/salesnav-limits.js";
import { RunRequestError, dataDirectory } from "../../../../lib/salesnav-runs.js";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";
export const maxDuration = 60;

// Adds an account, or changes the daily limit of one that is already there.
export const POST = directRoute(async ({ request }) => {
  const payload = await request.json().catch(() => null);
  const id = String(payload?.profileId || "").trim();
  const dailyLimit = Number(payload?.dailyLimit);

  if (payload?.ownerAgreed !== true) {
    throw new RunRequestError("Confirm that the owner of this LinkedIn account has agreed.");
  }
  if (!Number.isInteger(dailyLimit) || dailyLimit < MIN_DAILY_LIMIT || dailyLimit > MAX_DAILY_LIMIT) {
    throw new RunRequestError(
      `The daily limit must be a whole number from ${MIN_DAILY_LIMIT} to ${MAX_DAILY_LIMIT}`,
    );
  }

  const profile = (await loadGoLoginProfiles()).items.find((item) => item.id === id);
  if (!profile) {
    throw new RunRequestError("GoLogin has no profile with this ID.", 404);
  }

  const account = await openAccounts(dataDirectory()).add({
    id,
    name: profile.name,
    dailyLimit,
    ownerAgreed: true,
  });
  return NextResponse.json({ ok: true, account }, { status: 201 });
}, "Failed to add the account");
