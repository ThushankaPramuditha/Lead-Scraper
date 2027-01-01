import { NextResponse } from "next/server";
import { directRoute } from "../../../../../lib/direct-api.js";
import { openAccounts } from "../../../../../lib/salesnav-accounts.js";
import { RunRequestError, activeSearch, dataDirectory } from "../../../../../lib/salesnav-runs.js";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

export const DELETE = directRoute(async ({ params }) => {
  // A run keeps the accounts it started with, so removing one would not stop its use.
  if (await activeSearch()) {
    throw new RunRequestError("Stop the running search first, then remove the account.", 409);
  }
  if (!(await openAccounts(dataDirectory()).remove(String(params.accountId)))) {
    throw new RunRequestError("Account not found", 404);
  }
  return NextResponse.json({ ok: true });
}, "Failed to remove the account");
