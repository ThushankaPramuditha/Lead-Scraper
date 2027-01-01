import { directRoute } from "../../../../../../lib/direct-api.js";
import { salesNavSearchQueryFromUrl } from "../../../../../../lib/salesnav-chunker.js";
import { openSearchStore } from "../../../../../../lib/salesnav-direct-store.js";
import {
  RunRequestError,
  dataDirectory,
  isSearchKey,
  openRuns,
} from "../../../../../../lib/salesnav-runs.js";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

export const GET = directRoute(async ({ params }) => {
  const directory = dataDirectory();
  const record = isSearchKey(params.key) ? await openRuns(directory).get(params.key) : null;
  if (!record) {
    throw new RunRequestError("Search not found", 404);
  }

  const store = await openSearchStore(directory, salesNavSearchQueryFromUrl(record.searchUrl));
  const csv = await store.csv();
  if (!csv) {
    throw new RunRequestError("This search has no leads yet", 404);
  }
  const name = record.name.replace(/[^a-z0-9]+/gi, "-").replace(/^-|-$/g, "") || "leads";
  return new Response(csv, {
    headers: {
      "Cache-Control": "private, no-store",
      "Content-Disposition": `attachment; filename="${name}.csv"`,
      "Content-Type": "text/csv; charset=utf-8",
    },
  });
}, "Failed to download the leads");
