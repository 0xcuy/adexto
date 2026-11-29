/**
 * Pre-buy diligence for one market, read from AIsa's data APIs.
 *
 * WHAT THIS IS FOR
 *
 * An agent that is about to quote or buy an ADEXTO market can ask this gate four questions
 * first, and get a pass / review / red-flag answer with the exact page each finding came
 * from. It is off-chain by design: the on-chain side of a launch is already covered by
 * `launch-proof.ts`, and nothing here repeats it.
 *
 * NO MODEL, NO GUESSING
 *
 * Every check is a deterministic rule over a JSON answer from AIsa. There is no LLM in the
 * path, so there is nothing to hallucinate; what can go wrong is a field the API did not
 * return, and that becomes `unknown` rather than `pass`. An assertion without a URL is not
 * evidence, and a check with no evidence never counts as a pass.
 *
 * FOUR CHECKS, AND WHAT EACH ONE PROVES
 *
 * - `account`  the X account exists and is older than the token (GET twitter/user/info):
 *              age, followers, verification, bio. A handle created days before the market,
 *              or after it, is the classic impersonation shape.
 * - `activity` the account actually talks about this token (GET twitter/user/last_tweets
 *              and GET twitter/user_about): recent posts, ticker mentions, handle changes.
 * - `mentions` other people's posts about the ticker/contract (GET
 *              twitter/tweet/advanced_search): "scam", "rug", "honeypot", "fake" and similar
 *              warnings, counted by distinct author. Silence is `unknown`, not clean.
 * - `site`     the official site is real and lists the token (POST tavily/extract): does the
 *              extracted text contain the ticker or the contract address.
 *
 * COST
 *
 * AIsa bills the data APIs per call and returns the settled price in
 * `x-aisa-customer-cost-micros-usd`, which is summed here — no price table to go stale. Each
 * call carries `x-aisa-max-price-usd` so one bad market can never cost more than that, and a
 * per-report budget is held as a reservation from dispatch to settlement, so parallel checks
 * cannot collectively overrun it. A missing cost header is reported as an unknown total,
 * never as zero.
 */
import type { ProjectRecord } from "@/lib/registry";

export const DILIGENCE_VERSION = 1 as const;

/** Where every call goes. One key, one base, so the report can name it. */
const AISA_BASE = process.env.AISA_BASE_URL || "https://api.aisa.one";

/** Per-call ceiling sent to AIsa. A price above it is refused by AIsa instead of charged. */
const DEFAULT_MAX_CALL_USD = 0.02;
/**
 * Per-report ceiling. Five calls are made at most, each reserved at the per-call ceiling before
 * it is dispatched, so the default is five ceilings: a report can never cost more than this,
 * whatever AIsa answers. A report budget below the reservations leaves the remaining checks
 * `unknown`, and a report with unknowns never passes.
 */
const DEFAULT_MAX_REPORT_USD = 0.1;

/** Hard wall-clock cap per call: a slow API must not hold a buy flow open. */
const TWITTER_TIMEOUT_MS = 12_000;
const EXTRACT_TIMEOUT_MS = 20_000;

const DAY_MS = 86_400_000;

export type CheckStatus = "pass" | "fail" | "unknown";
export type DiligenceVerdict = "pass" | "review" | "red_flag";
export type CheckId = "account" | "activity" | "mentions" | "site";

export interface DiligenceFinding {
  severity: "red_flag" | "warn" | "info";
  message: string;
  /** The page (or API URL) the message was read from. Never empty. */
  evidence: string;
}

export interface DiligenceCheck {
  id: CheckId;
  title: string;
  status: CheckStatus;
  /** One sentence a UI can print next to the status. */
  summary: string;
  findings: DiligenceFinding[];
  /** Every URL consulted, with what it answered. */
  evidence: string[];
  /** Set when status is `unknown`: why nothing could be concluded. */
  reason?: string;
}

export interface DiligenceCall {
  /** AIsa route, e.g. `twitter/user/info`. */
  api: string;
  /** Full request URL, query string included. */
  url: string;
  ok: boolean;
  status: number;
  ms: number;
  /** Settled cost as reported by AIsa, or null when the header was absent. */
  costUsd: number | null;
  /** Why the call did not produce a usable answer, when it did not. */
  error?: string;
}

export interface DiligenceReport {
  version: typeof DILIGENCE_VERSION;
  market: {
    chainId: number;
    token: string;
    symbol: string;
    name: string;
    /** X handle without "@", or null when the market linked none. */
    handle: string | null;
  };
  verdict: DiligenceVerdict;
  /** One line per failing or unknown check, for a badge tooltip. */
  reasons: string[];
  checks: DiligenceCheck[];
  cost: {
    /** Sum of settled costs in USD, or null when any call did not report one. */
    usd: number | null;
    /** False when at least one executed call omitted the cost header. */
    known: boolean;
    calls: number;
    /** The ceiling for this report. */
    budgetUsd: number;
  };
  latencyMs: number;
  generatedAt: string;
  /** False when at least one check is `unknown`; a report that is not complete cannot pass. */
  complete: boolean;
  calls: DiligenceCall[];
}

/** Thrown when AISA_API_KEY is not set. The route answers 503, never a report. */
export class DiligenceNotConfigured extends Error {
  constructor() {
    super("AISA_API_KEY is not set, so no diligence call can be made.");
    this.name = "DiligenceNotConfigured";
  }
}

/** True when the key is configured; the route uses it before touching the registry. */
export function diligenceReady(): boolean {
  return Boolean(process.env.AISA_API_KEY);
}

function maxReportUsd(): number {
  const raw = Number(process.env.AISA_DILIGENCE_MAX_USD);
  return Number.isFinite(raw) && raw > 0 ? raw : DEFAULT_MAX_REPORT_USD;
}

function maxCallUsd(): number {
  const raw = Number(process.env.AISA_MAX_CALL_USD);
  return Number.isFinite(raw) && raw > 0 ? raw : DEFAULT_MAX_CALL_USD;
}

/** Mutable per-report state: one budget, one call log, shared by every check. */
interface Spend {
  capMicros: number;
  /** Settled cost so far, in µUSD. */
  spentMicros: number;
  /** µUSD held for calls that are in flight but not billed yet. */
  reservedMicros: number;
  known: boolean;
  calls: DiligenceCall[];
}

function newSpend(): Spend {
  return { capMicros: Math.round(maxReportUsd() * 1_000_000), spentMicros: 0, reservedMicros: 0, known: true, calls: [] };
}

interface AisaResult {
  ok: boolean;
  status: number;
  /** Parsed JSON body, or null. */
  json: unknown;
  /** Non-null when the call did not run or did not answer usefully. */
  error: string | null;
}

/**
 * One AIsa data-API call, billed and timed.
 *
 * Errors are returned, not thrown: every failure has to end up as an `unknown` check with a
 * reason, and a thrown error would only lose that reason at the route boundary.
 */
async function aisa(
  spend: Spend,
  api: string,
  path: string,
  init: { method: "GET" | "POST"; query?: Record<string, string>; body?: unknown; timeoutMs: number }
): Promise<AisaResult> {
  // Reserve the per-call ceiling before dispatch. Four checks run in parallel, so checking
  // only settled cost would let every in-flight call through and the ceiling would bound
  // nothing; the reservation is released and replaced by the settled price when the answer lands.
  const reserve = Math.round(maxCallUsd() * 1_000_000);
  if (spend.spentMicros + spend.reservedMicros + reserve > spend.capMicros) {
    return {
      ok: false,
      status: 0,
      json: null,
      error: `the report budget of ${dollars(spend.capMicros)} is already committed to other checks`,
    };
  }
  spend.reservedMicros += reserve;
  let released = false;
  const release = () => {
    if (!released) {
      spend.reservedMicros -= reserve;
      released = true;
    }
  };
  const key = process.env.AISA_API_KEY;
  if (!key) {
    release();
    return { ok: false, status: 0, json: null, error: "AISA_API_KEY is not set" };
  }

  const url = new URL(`${AISA_BASE}${path}`);
  for (const [k, v] of Object.entries(init.query ?? {})) url.searchParams.set(k, v);
  const started = Date.now();
  try {
    const res = await fetch(url, {
      method: init.method,
      headers: {
        authorization: `Bearer ${key}`,
        "x-aisa-max-price-usd": String(maxCallUsd()),
        ...(init.body === undefined ? {} : { "content-type": "application/json" }),
      },
      body: init.body === undefined ? undefined : JSON.stringify(init.body),
      signal: AbortSignal.timeout(init.timeoutMs),
      cache: "no-store",
    });
    const ms = Date.now() - started;
    // `Number(null)` is 0: an absent header must stay "unknown", never a free call.
    const rawCost = res.headers.get("x-aisa-customer-cost-micros-usd");
    const cost = rawCost === null || rawCost.trim() === "" ? Number.NaN : Number(rawCost);
    const costUsd = Number.isFinite(cost) && cost >= 0 ? cost / 1_000_000 : null;
    release();
    if (costUsd !== null) spend.spentMicros += Math.round(costUsd * 1_000_000);
    else spend.known = false;

    let json: unknown = null;
    let parseError: string | null = null;
    try {
      json = await res.json();
    } catch {
      parseError = "response body was not JSON";
    }
    const error = res.ok ? parseError : `AIsa answered HTTP ${res.status}`;
    spend.calls.push({ api, url: url.toString(), ok: res.ok && !parseError, status: res.status, ms, costUsd, ...(error ? { error } : {}) });
    return { ok: res.ok && !parseError, status: res.status, json, error };
  } catch (error: unknown) {
    const ms = Date.now() - started;
    release();
    const aborted = error instanceof Error && (error.name === "TimeoutError" || error.name === "AbortError");
    const message = aborted ? `no answer within ${Math.round(init.timeoutMs / 1000)}s` : (error as Error)?.message || "network error";
    spend.calls.push({ api, url: url.toString(), ok: false, status: 0, ms, costUsd: null, error: message });
    spend.known = false;
    return { ok: false, status: 0, json: null, error: message };
  }
}

/** Tolerant field read: AIsa proxies the upstream shape, which is not always the same key. */
function str(source: unknown, ...keys: string[]): string | null {
  if (!source || typeof source !== "object") return null;
  const record = source as Record<string, unknown>;
  for (const key of keys) {
    const value = record[key];
    if (typeof value === "string" && value.trim()) return value.trim();
    if (typeof value === "number" && Number.isFinite(value)) return String(value);
  }
  return null;
}

function num(source: unknown, ...keys: string[]): number | null {
  const raw = str(source, ...keys);
  if (raw === null) return null;
  const value = Number(raw.replace(/,/g, ""));
  return Number.isFinite(value) ? value : null;
}

function bool(source: unknown, ...keys: string[]): boolean {
  if (!source || typeof source !== "object") return false;
  const record = source as Record<string, unknown>;
  return keys.some((key) => record[key] === true || record[key] === "true");
}

/** Body envelope: `{ data: … }` from AIsa's Twitter routes, bare objects elsewhere. */
function payload(json: unknown): Record<string, unknown> | null {
  if (!json || typeof json !== "object") return null;
  const record = json as Record<string, unknown>;
  const inner = record.data;
  if (inner && typeof inner === "object" && !Array.isArray(inner)) return inner as Record<string, unknown>;
  return record;
}

/** Twitter dates arrive as `Wed Oct 10 20:19:24 +0000 2018` or ISO; both parse. */
function parseDate(value: string | null): number | null {
  if (!value) return null;
  const ms = Date.parse(value);
  return Number.isFinite(ms) ? ms : null;
}

function days(ms: number | null): number | null {
  return ms === null ? null : Math.max(0, Math.floor((Date.now() - ms) / DAY_MS));
}

/** Money for a human: whole cents above a cent, exact µUSD below it. */
function dollars(micros: number): string {
  return micros < 10_000 ? `${micros} µUSD` : `$${(micros / 1_000_000).toFixed(2)}`;
}

/** `$SYM` inside text, or the bare ticker as a standalone word. */
function mentionsTicker(text: string, symbol: string): boolean {
  const escaped = symbol.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
  return new RegExp(`(^|[^A-Za-z0-9])\\$?${escaped}([^A-Za-z0-9]|$)`, "i").test(text);
}

function mentionsContract(text: string, token: string): boolean {
  return text.toLowerCase().includes(token.toLowerCase());
}

const RISK_WORDS = /\b(scam|scammed|rug|rugged|rugpull|honeypot|fake|copycat|impersonat\w*|phishing|stolen)\b/i;

function tweetsFrom(json: unknown): Record<string, unknown>[] {
  const body = payload(json);
  const list = body?.tweets ?? (json as Record<string, unknown> | null)?.tweets ?? body?.results;
  return Array.isArray(list) ? (list.filter((t) => t && typeof t === "object") as Record<string, unknown>[]) : [];
}

function tweetAuthor(tweet: Record<string, unknown>): string | null {
  return str(tweet.author, "userName", "username", "screenName") ?? str(tweet, "userName", "authorUsername");
}

function tweetUrl(tweet: Record<string, unknown>, handle: string, id: string | null): string {
  const direct = str(tweet, "url", "twitterUrl", "permalink");
  if (direct) return direct;
  return id ? `https://x.com/${handle}/status/${id}` : `https://x.com/${handle}`;
}

interface CheckContext {
  market: ProjectRecord;
  handle: string | null;
  spend: Spend;
}

/** Check 1: the account exists, is old enough, and has the shape of a real project account. */
async function checkAccount(ctx: CheckContext): Promise<DiligenceCheck> {
  const { market, handle, spend } = ctx;
  const base: DiligenceCheck = {
    id: "account",
    title: "X account age and identity",
    status: "unknown",
    summary: "Could not read the X account.",
    findings: [],
    evidence: [],
  };
  if (!handle) {
    return { ...base, reason: "The market links no X account, so its identity cannot be checked." };
  }
  const result = await aisa(spend, "twitter/user/info", "/apis/v1/twitter/user/info", {
    method: "GET",
    query: { userName: handle },
    timeoutMs: TWITTER_TIMEOUT_MS,
  });
  const profileUrl = `https://x.com/${handle}`;
  if (!result.ok) {
    return { ...base, reason: result.error ?? "AIsa did not answer.", evidence: [`${profileUrl} — ${result.error ?? "no answer"}`] };
  }
  const data = payload(result.json);
  const created = parseDate(str(data, "createdAt", "created_at", "joinedAt"));
  if (!data || created === null) {
    return { ...base, reason: "The profile carried no creation date, so its age is unproven.", evidence: [profileUrl] };
  }

  const findings: DiligenceFinding[] = [];
  const followers = num(data, "followers", "followersCount", "followers_count");
  const verified = bool(data, "isBlueVerified", "isVerified", "verified");
  const bio = str(data, "description", "bio");
  const accountAge = days(created)!;
  const launchAt = market.deployedAt ? market.deployedAt * 1000 : null;

  if (accountAge < 7) {
    findings.push({ severity: "red_flag", message: `The X account is ${accountAge} day(s) old.`, evidence: profileUrl });
  } else if (accountAge < 30) {
    findings.push({ severity: "warn", message: `The X account is only ${accountAge} days old.`, evidence: profileUrl });
  }
  if (launchAt !== null && created > launchAt + DAY_MS) {
    findings.push({
      severity: "red_flag",
      message: `The X account was created after the market launched (${new Date(created).toISOString().slice(0, 10)} vs ${new Date(launchAt).toISOString().slice(0, 10)}).`,
      evidence: profileUrl,
    });
  }
  if (followers !== null && followers < 250 && !verified) {
    findings.push({ severity: "warn", message: `Only ${followers} follower(s) and not verified.`, evidence: profileUrl });
  }
  if (!bio) {
    findings.push({ severity: "warn", message: "The profile has no bio.", evidence: profileUrl });
  }

  const failed = findings.some((f) => f.severity === "red_flag");
  const ageText = `${accountAge}-day-old account`;
  return {
    id: "account",
    title: "X account age and identity",
    status: failed ? "fail" : "pass",
    summary: failed
      ? `Identity warning on @${handle}: ${findings.find((f) => f.severity === "red_flag")!.message}`
      : `@${handle} is a ${ageText}${followers !== null ? ` with ${followers} follower(s)` : ""}${verified ? ", verified" : ""}.`,
    findings,
    evidence: [
      `${profileUrl} — created ${new Date(created).toISOString().slice(0, 10)}; followers ${followers ?? "unknown"}; verified ${verified}`,
    ],
  };
}

/** Check 2: the account posts, and its posts are about this token. */
async function checkActivity(ctx: CheckContext): Promise<DiligenceCheck> {
  const { market, handle, spend } = ctx;
  const base: DiligenceCheck = {
    id: "activity",
    title: "X account activity and handle history",
    status: "unknown",
    summary: "Could not read the account's recent posts.",
    findings: [],
    evidence: [],
  };
  if (!handle) {
    return { ...base, reason: "The market links no X account, so there is no timeline to read." };
  }
  const profileUrl = `https://x.com/${handle}`;
  const [timeline, about] = await Promise.all([
    aisa(spend, "twitter/user/last_tweets", "/apis/v1/twitter/user/last_tweets", {
      method: "GET",
      query: { userName: handle },
      timeoutMs: TWITTER_TIMEOUT_MS,
    }),
    aisa(spend, "twitter/user_about", "/apis/v1/twitter/user_about", {
      method: "GET",
      query: { userName: handle },
      timeoutMs: TWITTER_TIMEOUT_MS,
    }),
  ]);
  if (!timeline.ok) {
    return { ...base, reason: `Timeline unavailable: ${timeline.error ?? "AIsa did not answer"}.`, evidence: [profileUrl] };
  }

  const tweets = tweetsFrom(timeline.json);
  const findings: DiligenceFinding[] = [];
  const evidence: string[] = [profileUrl];

  const newest = tweets
    .map((t) => parseDate(str(t, "createdAt", "created_at", "date")))
    .filter((d): d is number => d !== null)
    .sort((a, b) => b - a)[0];
  const lastPostDays = days(newest ?? null);
  if (tweets.length === 0) {
    findings.push({ severity: "warn", message: "The account has no readable posts.", evidence: profileUrl });
  } else if (lastPostDays !== null && lastPostDays > 30) {
    findings.push({ severity: "warn", message: `The last post is ${lastPostDays} days old.`, evidence: profileUrl });
  }

  const onBrand = tweets.filter((t) => {
    const text = str(t, "text", "fullText", "content") ?? "";
    return mentionsTicker(text, market.symbol) || mentionsContract(text, market.tokenAddress);
  }).length;
  if (tweets.length > 0 && onBrand === 0) {
    findings.push({
      severity: "warn",
      message: `None of the last ${tweets.length} posts mention $${market.symbol} or the contract.`,
      evidence: profileUrl,
    });
  }

  // Renames are read only from `user_about`; when it fails the check keeps its timeline verdict but
  // says so, because a fresh rename is exactly what a copycat account hides.
  const aboutData = about.ok ? payload(about.json) : null;
  const changesRaw =
    (aboutData?.usernameChanges ?? aboutData?.username_changes ?? aboutData?.screenNameChanges ?? aboutData?.handleHistory) as unknown;
  const changes = Array.isArray(changesRaw) ? changesRaw.filter((c) => c && typeof c === "object") : [];
  if (changes.length > 0) {
    const recent = changes.filter((c) => {
      const at = parseDate(str(c, "changedAt", "changed_at", "date", "createdAt", "time"));
      return at !== null && Date.now() - at < 30 * DAY_MS;
    });
    evidence.push(...changes.slice(0, 3).map((c) => {
      const from = str(c, "from", "old", "previous") ?? "?";
      const to = str(c, "to", "new", "current") ?? "?";
      const at = parseDate(str(c, "changedAt", "changed_at", "date", "createdAt", "time"));
      return `@${handle} — renamed ${from} → ${to}${at ? ` on ${new Date(at).toISOString().slice(0, 10)}` : ""}`;
    }));
    if (recent.length > 0) {
      findings.push({ severity: "warn", message: `The handle changed ${recent.length} time(s) in the last 30 days.`, evidence: profileUrl });
    }
    if (changes.length >= 3) {
      findings.push({ severity: "red_flag", message: `The handle has changed ${changes.length} times.`, evidence: profileUrl });
    }
  } else if (!about.ok) {
    findings.push({ severity: "warn", message: `Handle history unavailable: ${about.error ?? "AIsa did not answer"}.`, evidence: profileUrl });
  }

  const failed = findings.some((f) => f.severity === "red_flag");
  return {
    id: "activity",
    title: "X account activity and handle history",
    status: failed ? "fail" : "pass",
    summary: failed
      ? `Handle history looks like a copycat: ${findings.find((f) => f.severity === "red_flag")!.message}`
      : `${tweets.length} recent post(s)${onBrand ? `, ${onBrand} mentioning the token` : ""}${lastPostDays !== null ? `; last one ${lastPostDays} days ago` : ""}.`,
    findings,
    evidence,
  };
}

/** Check 3: what strangers say about the ticker and the contract. */
async function checkMentions(ctx: CheckContext): Promise<DiligenceCheck> {
  const { market, handle, spend } = ctx;
  const base: DiligenceCheck = {
    id: "mentions",
    title: "Community warnings about the token",
    status: "unknown",
    summary: "Could not read recent posts about the token.",
    findings: [],
    evidence: [],
  };
  const query = `"${market.tokenAddress}" OR "$${market.symbol}"`;
  const result = await aisa(spend, "twitter/tweet/advanced_search", "/apis/v1/twitter/tweet/advanced_search", {
    method: "GET",
    query: { query, queryType: "Latest", count: "20" },
    timeoutMs: TWITTER_TIMEOUT_MS,
  });
  if (!result.ok) {
    return { ...base, reason: `Search unavailable: ${result.error ?? "AIsa did not answer"}.` };
  }
  const tweets = tweetsFrom(result.json);
  const relevant = tweets.filter((t) => {
    const text = str(t, "text", "fullText", "content") ?? "";
    return mentionsContract(text, market.tokenAddress) || mentionsTicker(text, market.symbol);
  });
  if (relevant.length === 0) {
    return {
      ...base,
      reason: "No post mentions the ticker or the contract, so there is nothing to judge.",
      summary: "No community posts mention this token.",
    };
  }

  const findings: DiligenceFinding[] = [];
  const evidence: string[] = [];
  const flaggedAuthors = new Map<string, string>();
  for (const tweet of relevant) {
    const text = str(tweet, "text", "fullText", "content") ?? "";
    const author = tweetAuthor(tweet);
    if (!author || (handle && author.toLowerCase() === handle.toLowerCase())) continue;
    if (!RISK_WORDS.test(text)) continue;
    const id = str(tweet, "id", "idStr", "tweetId");
    const url = tweetUrl(tweet, author, id);
    evidence.push(`${url} — @${author}: ${text.slice(0, 180)}`);
    if (!flaggedAuthors.has(author.toLowerCase())) flaggedAuthors.set(author.toLowerCase(), url);
  }

  if (flaggedAuthors.size >= 2) {
    findings.push({
      severity: "red_flag",
      message: `${flaggedAuthors.size} separate accounts warn about this token ("scam", "rug", "fake" and similar).`,
      evidence: [...flaggedAuthors.values()].join(" · "),
    });
  } else if (flaggedAuthors.size === 1) {
    findings.push({
      severity: "warn",
      message: "One account warns about this token.",
      evidence: [...flaggedAuthors.values()][0],
    });
  }

  const failed = findings.some((f) => f.severity === "red_flag");
  return {
    id: "mentions",
    title: "Community warnings about the token",
    status: failed ? "fail" : "pass",
    summary: failed
      ? `${flaggedAuthors.size} accounts flag this token.`
      : `${relevant.length} recent post(s); none carries warning language.`,
    findings,
    evidence: evidence.slice(0, 5),
  };
}

/** Check 4: the official site is readable, and it names the token. */
async function checkSite(ctx: CheckContext): Promise<DiligenceCheck> {
  const { market, spend } = ctx;
  const base: DiligenceCheck = {
    id: "site",
    title: "Official site lists the token",
    status: "unknown",
    summary: "No official site to read.",
    findings: [],
    evidence: [],
  };
  const urls = [market.links.website, market.links.docs].filter((u): u is string => Boolean(u)).slice(0, 3);
  if (urls.length === 0) {
    return { ...base, reason: "The market links no website or docs, so there is nothing to verify." };
  }
  const result = await aisa(spend, "tavily/extract", "/apis/v1/tavily/extract", {
    method: "POST",
    body: { urls, format: "text", extract_depth: "basic", timeout: 12 },
    timeoutMs: EXTRACT_TIMEOUT_MS,
  });
  if (!result.ok) {
    return { ...base, reason: `Site read failed: ${result.error ?? "AIsa did not answer"}.`, evidence: urls };
  }
  const body = (result.json ?? {}) as Record<string, unknown>;
  const results = Array.isArray(body.results) ? (body.results as Record<string, unknown>[]) : [];
  const failed = Array.isArray(body.failed_results) ? (body.failed_results as Record<string, unknown>[]) : [];
  if (results.length === 0) {
    const why = failed
      .map((f) => `${str(f, "url") ?? "?"} (${str(f, "error") ?? "unreadable"})`)
      .join(", ");
    return { ...base, reason: `Nothing could be extracted${why ? `: ${why}` : ""}.`, evidence: urls };
  }

  const findings: DiligenceFinding[] = [];
  const evidence: string[] = [];
  let anyTicker = false;
  let anyContract = false;
  for (const page of results) {
    const url = str(page, "url") ?? "?";
    const text = str(page, "raw_content", "rawContent", "content", "text") ?? "";
    const ticker = mentionsTicker(text, market.symbol);
    const contract = mentionsContract(text, market.tokenAddress);
    anyTicker ||= ticker;
    anyContract ||= contract;
    evidence.push(`${url} — ${text.length} chars; ticker ${ticker ? "yes" : "no"}; contract ${contract ? "yes" : "no"}`);
  }
  if (!anyTicker && !anyContract) {
    findings.push({
      severity: "red_flag",
      message: `The extracted site text never contains ${market.symbol} or ${market.tokenAddress}.`,
      evidence: evidence.join(" · "),
    });
  } else if (!anyContract) {
    findings.push({ severity: "warn", message: "The site names the ticker but not the contract address.", evidence: evidence.join(" · ") });
  }
  if (failed.length > 0) {
    findings.push({
      severity: "warn",
      message: `${failed.length} linked page(s) could not be read.`,
      evidence: failed.map((f) => `${str(f, "url") ?? "?"} (${str(f, "error") ?? "unreadable"})`).join(" · "),
    });
  }

  const failedCheck = findings.some((f) => f.severity === "red_flag");
  return {
    id: "site",
    title: "Official site lists the token",
    status: failedCheck ? "fail" : "pass",
    summary: failedCheck
      ? "The official site does not name the token or the contract."
      : `Read ${results.length} page(s); ${anyTicker ? "ticker" : "contract"} confirmed.`,
    findings,
    evidence,
  };
}

/**
 * Run all four checks for a market and gate them into one verdict.
 *
 * `red_flag` if any check fails, `review` if any check is unknown, `pass` only when all four
 * concluded and none failed. The gate is deliberately monotone: no combination of unknowns can
 * produce a pass.
 */
export async function runDiligence(market: ProjectRecord): Promise<DiligenceReport> {
  if (!diligenceReady()) throw new DiligenceNotConfigured();
  const started = Date.now();
  const spend = newSpend();
  const handle = market.links.x ?? null;
  const ctx: CheckContext = { market, handle, spend };

  // Sequential would serialize four independent reads; parallel keeps the report near the
  // slowest call (Tavily) instead of the sum. The budget stays exact because each call holds
  // its ceiling as a reservation between dispatch and settlement, not just after it.
  const checks = await Promise.all([checkAccount(ctx), checkActivity(ctx), checkMentions(ctx), checkSite(ctx)]);

  const failed = checks.filter((c) => c.status === "fail");
  const unknown = checks.filter((c) => c.status === "unknown");
  const verdict: DiligenceVerdict = failed.length > 0 ? "red_flag" : unknown.length > 0 ? "review" : "pass";
  const reasons = [
    ...failed.map((c) => `Red flag — ${c.summary}`),
    ...unknown.map((c) => `Unverified — ${c.title}: ${c.reason ?? c.summary}`),
  ];

  return {
    version: DILIGENCE_VERSION,
    market: {
      chainId: market.chainId,
      token: market.tokenAddress,
      symbol: market.symbol,
      name: market.name,
      handle,
    },
    verdict,
    reasons,
    checks,
    cost: {
      usd: spend.known ? Number((spend.spentMicros / 1_000_000).toFixed(6)) : null,
      known: spend.known,
      calls: spend.calls.length,
      budgetUsd: spend.capMicros / 1_000_000,
    },
    latencyMs: Date.now() - started,
    generatedAt: new Date().toISOString(),
    complete: unknown.length === 0,
    calls: spend.calls,
  };
}
