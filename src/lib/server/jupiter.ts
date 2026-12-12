import "server-only";
import type { TokenInfo, VenueKind } from "@/lib/types";
import { USDC_MINT } from "./gateway";
import { rateLimiter } from "./util";

// lite-api は無料・キー不要。レート制限に引っかからないよう間隔を空ける
const limit = rateLimiter(400, 2);

/** Jupiter が「経路なし」と答えたときの error（取得失敗とは区別する） */
export const NO_ROUTE = "no route";

// ---------- 取引所の種類（板 / Prop AMM / AMM） ----------
// 名前で分類する。research/venues.ts で、実際の経路に出てくる名前と合わせて確認したもの
const BOOK = /manifest|openbook|phoenix|serum/i;
const PROP = /solfi|humidifi|tessera|goonfi|zerofi|obric|lifinity|bisonfi|alphaq|aquifer|scorch|stabble/i;

export function venueKindOf(label: string): VenueKind {
  return BOOK.test(label) ? "Order book" : PROP.test(label) ? "Prop AMM" : "AMM";
}

let labelCache: { at: number; byKind: Record<VenueKind, string[]> } | null = null;

/** Jupiter が扱う取引所名を種類ごとに（1時間キャッシュ） */
async function labelsByKind(): Promise<Record<VenueKind, string[]>> {
  if (labelCache && Date.now() - labelCache.at < 3600_000) return labelCache.byKind;
  const res = await fetch("https://lite-api.jup.ag/swap/v1/program-id-to-label", { cache: "no-store" });
  if (!res.ok) throw new Error(`program-id-to-label HTTP ${res.status}`);
  const names = [...new Set(Object.values((await res.json()) as Record<string, string>))];
  const byKind: Record<VenueKind, string[]> = { "Prop AMM": [], AMM: [], "Order book": [] };
  for (const n of names) byKind[venueKindOf(n)].push(n);
  labelCache = { at: Date.now(), byKind };
  return byKind;
}

/** 種類ごとに「その種類の取引所だけ」で見積もる。取れない種類は error 付きで返す */
export async function jupiterVenueQuotes(token: TokenInfo, amountUsdc: number) {
  const kinds: VenueKind[] = ["Prop AMM", "AMM", "Order book"];
  let byKind: Record<VenueKind, string[]>;
  try {
    byKind = await labelsByKind();
  } catch {
    return kinds.map((kind) => ({ kind, qtyOut: null, route: "", error: "venue list unavailable" }));
  }
  return Promise.all(
    kinds.map(async (kind) => {
      if (!byKind[kind].length) return { kind, qtyOut: null, route: "", error: "no venues" };
      const q = await jupiterBuyQuote(token, amountUsdc, byKind[kind]);
      return { kind, ...q };
    }),
  );
}

export async function jupiterBuyQuote(token: TokenInfo, amountUsdc: number, dexes?: string[]) {
  return limit(async () => {
    const url =
      `https://lite-api.jup.ag/swap/v1/quote?inputMint=${USDC_MINT}&outputMint=${token.mint}` +
      `&amount=${Math.round(amountUsdc * 1e6)}&slippageBps=50` +
      (dexes ? `&dexes=${encodeURIComponent(dexes.join(","))}` : "");
    for (let attempt = 0; attempt < 3; attempt++) {
      let res: Response;
      try {
        res = await fetch(url, { cache: "no-store" });
      } catch {
        return { qtyOut: null, route: "", error: "network error" };
      }
      if (res.status === 429) {
        await new Promise((r) => setTimeout(r, 1500));
        continue;
      }
      const j = (await res.json().catch(() => ({}))) as any;
      if (!res.ok || !j.outAmount) {
        // 「経路がない」と「取れなかった（サーバー側の不調など）」を分ける
        const msg = `${j.errorCode ?? ""} ${j.error ?? ""}`;
        if (/route/i.test(msg) || (res.ok && !j.outAmount)) return { qtyOut: null, route: "", error: NO_ROUTE };
        return { qtyOut: null, route: "", error: `Jupiter HTTP ${res.status}${j.error ? `: ${j.error}` : ""}` };
      }
      const route = (j.routePlan ?? [])
        .map((r: any) => r.swapInfo?.label)
        .filter(Boolean)
        .join(" → ");
      return { qtyOut: Number(j.outAmount) / 10 ** token.decimals, route, error: undefined };
    }
    return { qtyOut: null, route: "", error: "rate limited" };
  });
}
