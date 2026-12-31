import { NextResponse } from "next/server";
import { requireAuthenticatedUser } from "../../../../lib/auth-guard";
import { fetchAllLeads, waitForListToSettle } from "../../../../lib/heyreach";
import {
  PRODUCT_COLOR_YELLOW,
  getProductById,
  normalizeProductColor,
  saveLeadsToSupabase,
} from "../../../../lib/data";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";
export const maxDuration = 300;

function writeEvent(controller, encoder, event) {
  controller.enqueue(encoder.encode(`${JSON.stringify(event)}\n`));
}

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

  const listId = String(payload?.listId || "").trim();
  const productId = String(payload?.productId || "").trim();
  const productName = String(payload?.productName || "").trim();
  const peeranalystLink = String(payload?.peeranalystLink || "").trim();
  const productColor = normalizeProductColor(payload?.productColor);
  const doNotFunnel = payload?.doNotFunnel === true;
  const searchUrl = String(payload?.searchUrl || "").trim();
  const orgUnitId = String(payload?.orgUnitId || "89701").trim();

  if (!listId || !productId || !searchUrl) {
    return NextResponse.json(
      { error: "listId, productId, and searchUrl are required" },
      { status: 400 },
    );
  }

  if (productColor === PRODUCT_COLOR_YELLOW && !productName) {
    return NextResponse.json({ error: "Product name is required" }, { status: 400 });
  }

  if (productColor === PRODUCT_COLOR_YELLOW && !peeranalystLink) {
    return NextResponse.json({ error: "PeerAnalyst link is required" }, { status: 400 });
  }

  const encoder = new TextEncoder();
  const stream = new ReadableStream({
    start(controller) {
      const send = (event) => {
        writeEvent(controller, encoder, event);
      };

      (async () => {
        try {
          send({
            type: "phase",
            phase: "checking-heyreach-status",
            message: "Checking Heyreach list progress.",
          });

          const product =
            productColor === PRODUCT_COLOR_YELLOW
              ? {
                  productId,
                  productName,
                  peeranalystLink,
                }
              : await getProductById(productId);
          const finalStatus = await waitForListToSettle({
            listId,
            orgUnitId,
            onUpdate({ observation }) {
              send({
                type: "settle-progress",
                phase: "checking-heyreach-status",
                count: observation.count,
                currentResults: observation.currentResults,
                totalResults: observation.totalResults,
                remainingResults: observation.remainingResults,
                heyreachStatus: observation.status,
                pollCount: observation.pollCount,
              });
            },
          });

          send({
            type: "phase",
            phase: "fetching-leads",
            message: "Loading the final set of leads.",
          });

          const leads = await fetchAllLeads({ listId });

          send({
            type: "phase",
            phase: "enriching-leads",
            total: leads.items.length,
            message: `Enriching ${leads.items.length} leads before saving to Supabase.`,
          });

          const saveResult = await saveLeadsToSupabase({
            product,
            leads: leads.items,
            searchUrl,
            productColor,
            doNotFunnel,
            onPhaseChange(progress) {
              send({
                type: "phase",
                ...progress,
              });
            },
            onEnrichmentProgress(progress) {
              send({
                type: "enrichment-progress",
                phase: "enriching-leads",
                ...progress,
              });
            },
          });

          send({
            type: "result",
            ok: true,
            finalStatus,
            leadCount: leads.totalCount,
            pagesFetched: leads.pagesFetched,
            savedToSupabase: saveResult,
            items: leads.items,
          });
        } catch (error) {
          send({
            type: "error",
            error: error instanceof Error ? error.message : "Failed to finalize scrape",
          });
        } finally {
          controller.close();
        }
      })();
    },
  });

  return new Response(stream, {
    headers: {
      "Cache-Control": "no-store",
      Connection: "keep-alive",
      "Content-Type": "application/x-ndjson; charset=utf-8",
    },
  });
}
