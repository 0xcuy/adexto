/**
 * Run the diligence gate over live ADEXTO markets and print one row per market.
 *
 * This is the demo harness, not a second implementation: it calls `GET /api/diligence` on a
 * running server, so what it prints is exactly what an agent or a UI would receive. Pull the
 * live registry first (`node scripts/pull-live-registry.mjs`), start the server, then:
 *
 *   node scripts/diligence-demo.mjs                 # first 8 live markets
 *   node scripts/diligence-demo.mjs --limit=12
 *   node scripts/diligence-demo.mjs ZEEBO LOOP      # named tickers
 *   node scripts/diligence-demo.mjs --base=http://127.0.0.1:3000
 *
 * Every row costs real AIsa credit; `--limit` defaults to 8 to keep a run under the $20 credit.
 */
import { readFileSync, existsSync } from "node:fs";
import { join } from "node:path";

const args = new Map(
  process.argv.slice(2).map((a) => {
    if (!a.startsWith("--")) return ["", a];
    const [k, ...v] = a.replace(/^--/, "").split("=");
    return [k, v.length ? v.join("=") : "true"];
  })
);
const named = process.argv.slice(2).filter((a) => !a.startsWith("--"));
const BASE = (args.get("base") || "http://127.0.0.1:3000").replace(/\/$/, "");
const LIMIT = Number(args.get("limit") || 8);
const STORE = join(process.env.ADEXTO_DATA_DIR || ".data", "projects.json");

/** Markets to check: named tickers, or live ones read from the same registry the server reads. */
function targets() {
  if (named.length > 0) {
    return named.map((symbol) => ({ symbol: symbol.toUpperCase(), chainId: null }));
  }
  if (!existsSync(STORE)) {
    console.error(`no registry at ${STORE}; run node scripts/pull-live-registry.mjs first`);
    process.exit(1);
  }
  const parsed = JSON.parse(readFileSync(STORE, "utf8"));
  const rows = Array.isArray(parsed) ? parsed : parsed.projects ?? [];
  return rows
    .filter((row) => row.poolLive !== false && row.symbol)
    .slice(0, LIMIT)
    .map((row) => ({ symbol: String(row.symbol).toUpperCase(), chainId: row.chainId ?? null }));
}

function money(micros) {
  if (micros === null || micros === undefined) return "unknown";
  return micros < 10_000 ? `${micros} µUSD` : `$${(micros / 1_000_000).toFixed(4)}`;
}

async function check(target) {
  const url = new URL(`${BASE}/api/diligence`);
  url.searchParams.set("symbol", target.symbol);
  if (target.chainId) url.searchParams.set("chainId", String(target.chainId));
  const started = Date.now();
  const res = await fetch(url, { headers: { accept: "application/json" } });
  const body = await res.json().catch(() => ({}));
  return { target, status: res.status, body, ms: Date.now() - started };
}

const rows = targets();
const results = [];
for (const target of rows) {
  process.stdout.write(`${target.symbol.padEnd(9)} … `);
  const result = await check(target);
  if (result.status !== 200) {
    console.log(`HTTP ${result.status} ${result.body?.error ?? ""} ${result.body?.detail ?? ""}`.trim());
    results.push(result);
    continue;
  }
  const checks = Object.fromEntries(result.body.checks.map((c) => [c.id, c.status]));
  const costMicros = result.body.cost.usd === null ? null : Math.round(result.body.cost.usd * 1_000_000);
  console.log(
    `${String(result.body.verdict).padEnd(8)} account=${checks.account} activity=${checks.activity} mentions=${checks.mentions} site=${checks.site} ` +
      `calls=${result.body.cost.calls} cost=${money(costMicros)} ${result.body.latencyMs}ms`
  );
  results.push(result);
}

const ok = results.filter((r) => r.status === 200);
const spent = ok.reduce((sum, r) => sum + (r.body.cost.usd ?? 0), 0);
const unpriced = ok.filter((r) => !r.body.cost.known).length;
const calls = ok.reduce((sum, r) => sum + r.body.cost.calls, 0);
const avg = ok.length ? Math.round(ok.reduce((sum, r) => sum + r.body.latencyMs, 0) / ok.length) : 0;

console.log("");
console.log(`markets   : ${ok.length}/${results.length} answered`);
console.log(`verdicts  : ${["pass", "review", "red_flag"].map((v) => `${v}=${ok.filter((r) => r.body.verdict === v).length}`).join(" ")}`);
console.log(`AIsa      : ${calls} calls, ${money(Math.round(spent * 1_000_000))} settled${unpriced ? ` (+${unpriced} report(s) without a cost header)` : ""}`);
console.log(`latency   : ${avg}ms average per report`);

if (ok.some((r) => !r.body.complete)) console.log("note      : at least one report is incomplete; its verdict cannot be pass");

const failed = results.some((r) => r.status !== 200);
process.exit(failed ? 1 : 0);
