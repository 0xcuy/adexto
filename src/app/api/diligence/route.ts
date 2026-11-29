import { NextResponse } from "next/server";
import { findProject } from "@/lib/registry";
import { DiligenceNotConfigured, diligenceReady, runDiligence } from "@/lib/diligence-gate";

/**
 * `GET /api/diligence?token=&chainId=` — the pre-buy gate for one market, read from AIsa.
 *
 * `token` is a token address or slug; `symbol` also works. `chainId` is optional and only
 * disambiguates a ticker that trades on more than one chain, the same rule `findProject` uses
 * for every other market tool. The body is `DiligenceReport` from `src/lib/diligence-gate.ts`.
 *
 * Read-only and not cached: every check is a paid AIsa call made for this request, and a
 * report from ten minutes ago is exactly what a fast-moving launch makes stale. The report
 * carries its own settled cost, so a caller can meter itself without a price table.
 *
 * Without `AISA_API_KEY` this answers 503 `not_configured` and no report at all. A gate that
 * cannot check must not be able to say "pass".
 */
export const dynamic = "force-dynamic";

export async function GET(req: Request) {
  const url = new URL(req.url);
  const rawChain = url.searchParams.get("chainId");
  const chainId = rawChain === null ? null : Number(rawChain);
  const token = (url.searchParams.get("token") ?? url.searchParams.get("symbol") ?? "").trim();
  if (rawChain !== null && (!Number.isInteger(chainId) || (chainId as number) <= 0)) {
    return NextResponse.json({ error: "chainId must be a positive integer." }, { status: 400 });
  }
  if (!token || token.length > 64 || !/^[A-Za-z0-9_-]+$/.test(token)) {
    return NextResponse.json({ error: "Pass token (address or slug) or symbol." }, { status: 400 });
  }
  if (!diligenceReady()) {
    return NextResponse.json(
      { error: "not_configured", detail: "AISA_API_KEY is not set, so no diligence call can be made." },
      { status: 503, headers: { "cache-control": "no-store" } }
    );
  }
  const market = findProject(token, chainId);
  if (!market) {
    return NextResponse.json({ error: "unknown_market", detail: "Not an ADEXTO market." }, { status: 404 });
  }
  try {
    const report = await runDiligence(market);
    return NextResponse.json(report, { headers: { "cache-control": "no-store" } });
  } catch (error: unknown) {
    if (error instanceof DiligenceNotConfigured) {
      return NextResponse.json({ error: "not_configured" }, { status: 503, headers: { "cache-control": "no-store" } });
    }
    const message = String((error as Error)?.message ?? error).slice(0, 200);
    return NextResponse.json({ error: `Diligence failed: ${message}` }, { status: 502, headers: { "cache-control": "no-store" } });
  }
}
