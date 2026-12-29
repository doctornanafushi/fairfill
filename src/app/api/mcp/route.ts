/**
 * FairFill の MCP サーバー（読み取り専用）
 *
 * 外部の AI エージェントが FairFill を「価格の公正さを確かめる道具」として使えるようにする。
 * 公開するのは見積もり・分析・検証だけで、入金・購入・出金のようにお金が動く機能は出さない。
 *
 * 接続先: https://fairfill.vercel.app/api/mcp （Streamable HTTP）
 */
import { createMcpHandler } from "mcp-handler";
import { z } from "zod";
import { compare } from "@/lib/server/compare";
import { curve, DEFAULT_SIZES } from "@/lib/server/curve";
import { tokensForTicker } from "@/lib/server/gateway";
import { verifyReport } from "@/lib/server/report";
import type { CompareResult, CurveResult, CurveSeries, QuoteOption, TokenInfo } from "@/lib/types";

export const maxDuration = 60; // price_curve は見積もりを数十回取るので長め

// ---------- 呼び出し回数の制限（インスタンスごとの簡易版） ----------
const WINDOW_MS = 60_000;
const LIMIT_PER_WINDOW = Number(process.env.MCP_RATE_LIMIT ?? 20);
const hits = new Map<string, number[]>();

function rateLimited(key: string): boolean {
  const now = Date.now();
  const recent = (hits.get(key) ?? []).filter((t) => now - t < WINDOW_MS);
  recent.push(now);
  hits.set(key, recent);
  return recent.length > LIMIT_PER_WINDOW;
}

// ---------- AI に返す形への変換 ----------
const VERDICT: Record<string, string> = { good: "fair", caution: "caution", danger: "overpriced", unknown: "no_quote" };
const round = (n: number | null | undefined, d = 4) => (n == null ? null : Number(n.toFixed(d)) || 0); // -0 を 0 に
const pct = (n: number | null | undefined, d = 2) => (n == null ? "n/a" : (Math.abs(n) < 0.5 / 10 ** d ? 0 : n).toFixed(d));

function tokenView(t: TokenInfo) {
  return { symbol: t.symbol, issuer: t.issuer, chain: "solana", mint: t.mint, shares_per_token: t.multiplier };
}

function optionView(o: QuoteOption) {
  return {
    token: o.token.symbol,
    issuer: o.token.issuer,
    venue: o.venue.toLowerCase(),
    route: o.route || null,
    tokens_out: round(o.qtyOut, 8),
    shares_out: round(o.shares, 8),
    price_per_share_usdc: round(o.price, 4),
    vs_reference_pct: round(o.overpayPct, 2),
    verdict: VERDICT[o.verdict] ?? o.verdict,
    venue_breakdown: o.venueBreakdown?.map((b) => ({ kind: b.kind, price_per_share_usdc: round(b.price, 4), route: b.route, error: b.error ?? null })),
    error: o.error ?? null,
  };
}

function referenceView(r: CompareResult["reference"]) {
  return r ? { price_usdc: round(r.price, 4), source: r.label, age_sec: r.ageSec == null ? null : Math.round(r.ageSec), stale: r.stale } : null;
}

function cheaperPct(best: QuoteOption, next: QuoteOption): number | null {
  if (best.price == null || next.price == null || next.price <= 0) return null;
  return round(((next.price - best.price) / next.price) * 100, 3);
}

// 推奨の次に安い選択肢（見積もりが取れたものだけ）と、最も高い選択肢
function ranked(c: CompareResult) {
  const quoted = c.options.filter((o) => !o.error && o.price != null && o.price > 0).sort((a, b) => a.price! - b.price!);
  const best = c.best;
  const nextBest = best ? quoted.find((o) => o !== best && !(o.token.symbol === best.token.symbol && o.venue === best.venue)) ?? null : null;
  const worst = quoted.length ? quoted[quoted.length - 1] : null;
  return { best, nextBest, worst };
}

function compareView(c: CompareResult) {
  const { best, nextBest, worst } = ranked(c);
  return {
    ticker: c.ticker,
    amount_usdc: c.amountUsdc,
    reference: referenceView(c.reference),
    options: c.options.map(optionView),
    recommended: best
      ? {
          ...optionView(best),
          // 判断にはこちらを使う：2番目に安い選択肢と比べてどれだけ安いか
          vs_next_best: nextBest
            ? {
                token: nextBest.token.symbol,
                venue: nextBest.venue.toLowerCase(),
                price_per_share_usdc: round(nextBest.price, 4),
                cheaper_by_pct: cheaperPct(best, nextBest),
              }
            : null,
          // 最も高い選択肢との差。その選択肢が壊れた流動性（overpriced）だと大きく出るので、参考程度に
          vs_worst: worst && worst !== best
            ? {
                token: worst.token.symbol,
                venue: worst.venue.toLowerCase(),
                verdict: VERDICT[worst.verdict] ?? worst.verdict,
                saves_usdc: round(c.savedVsWorstUsd, 2),
              }
            : null,
        }
      : null,
    warnings: c.warnings,
    thresholds_pct: { caution: c.thresholds.warnPct, overpriced: c.thresholds.dangerPct },
    quote_only: true, // 見積もりだけで、何も執行していない
    fetched_at: c.fetchedAt,
  };
}

function compareSummary(c: CompareResult): string {
  const ref = c.reference ? `$${c.reference.price.toFixed(2)}${c.reference.stale ? " (stale: US market may be closed)" : ""}` : "unavailable";
  const { nextBest } = ranked(c);
  const best = c.best
    ? `${c.best.token.symbol} via ${c.best.venue}, $${c.best.price?.toFixed(2)}/share (${pct(c.best.overpayPct)}% vs reference)` +
      (nextBest
        ? `, ${pct(cheaperPct(c.best, nextBest))}% cheaper than the next best (${nextBest.token.symbol} via ${nextBest.venue})`
        : "")
    : "none — no fair option right now, better not to buy";
  return [
    `${c.ticker}, $${c.amountUsdc}: reference ${ref}.`,
    `Recommended: ${best}.`,
    ...c.warnings.map((w) => `Warning: ${w}`),
    "Quote only — nothing was executed.",
  ].join("\n");
}

// 直線フィットをAIが誤解しないように、形と信頼できるかを添える
const FLAT_PCT = 0.5; // 試した範囲で価格の変化が0.5%未満なら「平ら」
const MIN_POINTS = 3;
const MIN_R2 = 0.95;

function fitView(fit: CurveSeries["fit"], sizes: number[]) {
  if (!fit) return null;
  const maxSize = Math.max(...sizes);
  const changePct = fit.alpha > 0 ? (Math.abs(fit.beta) * maxSize * 100) / fit.alpha : null;
  const base = { alpha: round(fit.alpha, 6), beta: round(fit.beta, 10), r2: round(fit.r2, 4), points_used: fit.used };

  if (changePct != null && changePct < FLAT_PCT) {
    return {
      ...base,
      shape: "flat",
      reliable: true,
      depth_usdc: null,
      note: `Price barely changes with size (under ${FLAT_PCT}% across the tested range): deep liquidity, size does not matter here. r2 is not meaningful for a flat line.`,
    };
  }
  if (fit.used < MIN_POINTS) {
    return {
      ...base,
      shape: "unknown",
      reliable: false,
      depth_usdc: null,
      note: `Only ${fit.used} usable points (r2 is trivially 1). The price jumps at larger sizes, so liquidity is thin or not AMM-like. Do not use alpha/beta to predict prices.`,
    };
  }
  const reliable = fit.r2 != null && fit.r2 >= MIN_R2;
  return {
    ...base,
    shape: "amm_linear",
    reliable,
    depth_usdc: round(fit.depthUsdc, 2),
    note: reliable
      ? "Fits the AMM model well; depth_usdc ≈ the pool's USDC-side liquidity."
      : `Weak fit (r2 < ${MIN_R2}); treat alpha/beta/depth as rough.`,
  };
}

function crossoverView(c: CurveResult["crossovers"][number]) {
  let cheaper: "gateway_always" | "amm_always" | "gateway_above" | "gateway_below" | "unknown" = "unknown";
  if (c.breakEvenUsdc === 0) cheaper = "gateway_always";
  else if (c.breakEvenUsdc == null && c.note.startsWith("The AMM is cheaper")) cheaper = "amm_always";
  else if (c.breakEvenUsdc != null) cheaper = c.note.startsWith("Below") ? "gateway_below" : "gateway_above";
  return {
    token: c.token,
    cheaper,
    // cheaper が gateway_above / gateway_below のときだけ入る分岐点
    break_even_usdc: cheaper === "gateway_above" || cheaper === "gateway_below" ? round(c.breakEvenUsdc, 2) : null,
    note: c.note,
  };
}

function curveView(r: CurveResult) {
  return {
    ticker: r.ticker,
    reference: referenceView(r.reference),
    sizes_usdc: r.sizes,
    series: r.series.map((s) => ({
      key: s.key,
      token: s.token.symbol,
      venue: s.venue.toLowerCase(),
      points: s.points.map((p) => ({ amount_usdc: p.amountUsdc, price_per_share_usdc: round(p.price, 4), vs_reference_pct: round(p.overpayPct, 2) })),
      fit: fitView(s.fit, r.sizes),
    })),
    crossovers: r.crossovers.map(crossoverView),
    model: "AMM average price p(Δ) = α + βΔ (exact for constant-product pools); depth ≈ α/β",
    quote_only: true,
    fetched_at: r.fetchedAt,
  };
}

// ---------- 結果を返す共通の形（要約文 + 構造化した JSON） ----------
function ok(summary: string, data: unknown) {
  return {
    content: [
      { type: "text" as const, text: summary },
      { type: "text" as const, text: JSON.stringify(data) },
    ],
    structuredContent: data as Record<string, unknown>,
  };
}

function fail(message: string) {
  return { content: [{ type: "text" as const, text: message }], isError: true };
}

const READ_ONLY = { readOnlyHint: true, destructiveHint: false, idempotentHint: false, openWorldHint: true };

// ---------- MCP サーバー ----------
const handler = createMcpHandler(
  (server) => {
    server.registerTool(
      "compare_prices",
      {
        title: "Compare prices for a tokenized stock",
        description:
          "Before buying a tokenized stock on Solana, compare the AMM (Jupiter), True Markets Gateway and the real stock price at the same moment, for every token of that stock (xStocks, Ondo). Returns each route's price per real share (fees included, share multiplier applied), its deviation from the real price, a verdict (fair / caution / overpriced / no_quote) and the fairest route. Quote only: nothing is executed.",
        inputSchema: z.object({
          ticker: z.string().min(1).max(20).describe('Stock ticker or token symbol, e.g. "AAPL", "TSM", "AAPLX"'),
          amount_usdc: z.number().min(1).max(100_000).describe("How much you would spend, in USDC"),
        }),
        annotations: READ_ONLY,
      },
      async ({ ticker, amount_usdc }) => {
        if (rateLimited("global")) return fail("Rate limit reached. Please try again in a minute.");
        try {
          const c = await compare(ticker.trim(), amount_usdc);
          return ok(compareSummary(c), compareView(c));
        } catch (e: any) {
          return fail(`compare_prices failed: ${e?.message ?? "unknown error"}`);
        }
      },
    );

    server.registerTool(
      "price_curve",
      {
        title: "Price vs order size",
        description:
          "Show how the price per share of a tokenized stock changes with order size on each route, and the order size above which Gateway becomes cheaper than the AMM (break-even). Use it to choose an order size or to decide whether to split an order. Slower than compare_prices (it takes many quotes). Quote only.",
        inputSchema: z.object({
          ticker: z.string().min(1).max(20).describe('Stock ticker or token symbol, e.g. "TSM"'),
          sizes_usdc: z
            .array(z.number().min(1).max(100_000))
            .min(3)
            .max(10)
            .optional()
            .describe(`Order sizes to quote, in USDC. Default: ${DEFAULT_SIZES.join(", ")}`),
        }),
        annotations: READ_ONLY,
      },
      async ({ ticker, sizes_usdc }) => {
        if (rateLimited("global")) return fail("Rate limit reached. Please try again in a minute.");
        try {
          const sizes = sizes_usdc ? [...new Set(sizes_usdc)].sort((a, b) => a - b) : DEFAULT_SIZES;
          const r = await curve(ticker.trim(), sizes);
          const lines = r.crossovers.map((c) => `${c.token}: ${c.note}`);
          const unreliable = r.series.filter((x) => {
            const f = fitView(x.fit, r.sizes);
            return f && !f.reliable;
          });
          if (unreliable.length) lines.push(`Unreliable fit (thin liquidity): ${unreliable.map((x) => x.key).join(", ")}.`);
          return ok([`${r.ticker}: price curve over ${r.sizes.join(", ")} USDC.`, ...lines, "Quote only."].join("\n"), curveView(r));
        } catch (e: any) {
          return fail(`price_curve failed: ${e?.message ?? "unknown error"}`);
        }
      },
    );

    server.registerTool(
      "list_tokens",
      {
        title: "List tokens for a stock",
        description:
          "List the tokenized versions of a stock on Solana (e.g. xStocks and Ondo), with each token's mint address and how many real shares one token represents (on-chain Token-2022 multiplier: dividends, splits).",
        inputSchema: z.object({
          ticker: z.string().min(1).max(20).describe('Stock ticker or token symbol, e.g. "NFLX"'),
        }),
        annotations: { ...READ_ONLY, idempotentHint: true },
      },
      async ({ ticker }) => {
        if (rateLimited("global")) return fail("Rate limit reached. Please try again in a minute.");
        try {
          const r = await tokensForTicker(ticker.trim());
          if (!r.tokens.length) return fail(`No tokenized stock found for "${ticker}".`);
          const data = { ticker: r.ticker, name: r.tokens[0]?.name ?? null, tokens: r.tokens.map(tokenView) };
          const summary = `${r.ticker}: ${r.tokens.map((t) => `${t.symbol} (${t.issuer}, 1 token = ${t.multiplier} share)`).join(", ")}`;
          return ok(summary, data);
        } catch (e: any) {
          return fail(`list_tokens failed: ${e?.message ?? "unknown error"}`);
        }
      },
    );

    server.registerTool(
      "verify_report",
      {
        title: "Verify a FairFill best execution report",
        description:
          "Check that a FairFill best execution report link is genuine and unmodified. Pass the share link or the value after ?r=. If genuine, returns the report: the executed route and fill price per share, every option at that moment, savings vs the worst option and the difference vs the cheapest option.",
        inputSchema: z.object({
          report_token: z.string().min(10).max(20_000).describe("The share link (fairfill.vercel.app/report?r=...) or just the value of its r parameter"),
        }),
        annotations: { ...READ_ONLY, idempotentHint: true, openWorldHint: false },
      },
      async ({ report_token }) => {
        // 共有リンク全体を渡されても、r= の部分だけを取り出す
        let token = report_token.trim();
        const m = token.match(/[?&]r=([^&#\s]+)/);
        if (m) token = decodeURIComponent(m[1]);
        const v = verifyReport(token);
        if (!v) return ok("Not a FairFill report: the link could not be read.", { valid: false, reason: "unreadable" });
        if (!v.verified)
          return ok(
            "Not a genuine FairFill report: the signature does not match (the link was modified, or it was issued by a different FairFill deployment).",
            { valid: false, reason: "signature_mismatch" },
          );
        const r = v.report;
        const summary =
          `Genuine report: bought $${r.amountUsdc} of ${r.ticker} as ${r.token.symbol} via ${r.venue} at $${r.fillPricePerShare.toFixed(2)}/share ` +
          `on ${r.executedAt}. Saved vs worst: ${r.savedVsWorstPct != null ? r.savedVsWorstPct.toFixed(2) + "%" : "n/a"}.`;
        return ok(summary, { valid: true, report: r });
      },
    );
  },
  { serverInfo: { name: "fairfill", version: "0.1.0" } },
);

export { handler as GET, handler as POST, handler as DELETE };
