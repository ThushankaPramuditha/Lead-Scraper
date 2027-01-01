import { NextResponse } from "next/server";

import { requireAuthenticatedUser } from "./auth-guard";
import { RunRequestError } from "./salesnav-runs.js";

/** Checks the login and turns errors into a JSON answer, for the /api/direct routes. */
export function directRoute(action, fallback) {
  return async (request, context) => {
    const user = await requireAuthenticatedUser();

    if (!user) {
      return NextResponse.json({ error: "Unauthorized" }, { status: 401 });
    }

    try {
      return await action({ request, user, params: (await context?.params) || {} });
    } catch (error) {
      if (!(error instanceof RunRequestError)) {
        console.error(`[direct] ${fallback}:`, error);
      }
      return NextResponse.json(
        { error: error instanceof Error ? error.message : fallback },
        { status: error instanceof RunRequestError ? error.status : 500 },
      );
    }
  };
}
