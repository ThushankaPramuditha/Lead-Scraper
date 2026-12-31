import { NextResponse } from "next/server";
import { requireAuthenticatedUser } from "../../../../lib/auth-guard";
import { chooseAccount, createScrape, ensureAccessToken, extractListId, loadValidAccounts } from "../../../../lib/heyreach";
import {
  PRODUCT_COLOR_YELLOW,
  getProductById,
  normalizeProductColor,
} from "../../../../lib/data";
import { optionalEnv } from "../../../../lib/env.js";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";
export const maxDuration = 60;
const DEFAULT_ORG_UNIT_ID = optionalEnv("HEYREACH_ORG_UNIT_ID", "89701");

export async function POST(request) {
  const user = await requireAuthenticatedUser();

  if (!user) {
    return NextResponse.json({ error: "Unauthorized" }, { status: 401 });
  }

  try {
    const payload = await request.json();
    const searchUrl = String(payload?.searchUrl || "").trim();
    const productId = String(payload?.productId || "").trim();
    const productNameInput = String(payload?.productName || "").trim();
    const peeranalystLink = String(payload?.peeranalystLink || "").trim();
    const productColor = normalizeProductColor(payload?.productColor);
    const doNotFunnel = payload?.doNotFunnel === true;
    const senderChoice = String(payload?.senderChoice || "random").trim() || "random";
    const orgUnitId = String(payload?.orgUnitId || DEFAULT_ORG_UNIT_ID).trim() || DEFAULT_ORG_UNIT_ID;

    if (!searchUrl) {
      return NextResponse.json({ error: "Search URL is required" }, { status: 400 });
    }

    if (!productId) {
      return NextResponse.json({ error: "Product ID is required" }, { status: 400 });
    }

    if (productColor === PRODUCT_COLOR_YELLOW && !productNameInput) {
      return NextResponse.json({ error: "Product name is required" }, { status: 400 });
    }

    if (productColor === PRODUCT_COLOR_YELLOW && !peeranalystLink) {
      return NextResponse.json({ error: "PeerAnalyst link is required" }, { status: 400 });
    }

    const product =
      productColor === PRODUCT_COLOR_YELLOW
        ? {
            productId,
            productName: productNameInput,
            peeranalystLink,
          }
        : await getProductById(productId);
    const productName = String(product.productName || "").trim();

    if (!productName) {
      return NextResponse.json(
        { error: "Selected product is missing a product name" },
        { status: 400 },
      );
    }

    const token = await ensureAccessToken();
    const accountPayload = await loadValidAccounts({ token, orgUnitId });
    const selectedAccount = chooseAccount(accountPayload.items || [], senderChoice);
    const scrapeResponse = await createScrape({
      token,
      linkedinAccountId: selectedAccount.queueTargetId || selectedAccount.id,
      searchUrl,
      productName,
      orgUnitId,
    });
    const listId = extractListId(scrapeResponse);

    return NextResponse.json({
      ok: true,
      listId,
      product: {
        productId: String(product.productId),
        productName: product.productName,
        peeranalystLink: product.peeranalystLink,
        productColor,
        doNotFunnel,
      },
      selectedAccount,
    });
  } catch (error) {
    return NextResponse.json(
      { error: error instanceof Error ? error.message : "Failed to start scrape" },
      { status: 400 },
    );
  }
}
