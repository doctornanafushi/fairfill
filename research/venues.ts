// venues.ts — Jupiter の見積もりを「取引所の種類ごと」に分けて取る（キー不要・取引しない）
//
//   npx tsx research/venues.ts 10 100 1000
//   OUT_MINT=<ミント> OUT_DECIMALS=8 npx tsx research/venues.ts 5 100
//
// 種類（Jupiter の dexes パラメータで、その種類の取引所だけを使わせる）
//   all        … 制限なし（いつもの Jupiter）
//   AMM        … 定数積・集中流動性などのプール（Raydium, Orca Whirlpool, Meteora など）
//   Order book … 板（Manifest, OpenBook, Phoenix）
//   Prop AMM   … マーケットメイカーが自分で価格を付けるプール（SolFi, HumidiFi, Tessera V など）
//
// 取引所の名前は Jupiter の program-id-to-label から毎回取得し、名前で分類する。
// 分類に自信がない名前は最後に一覧で出すので、目で確認して PROP / BOOK の正規表現を直すこと。
import { mkdirSync, writeFileSync } from "node:fs";

const USDC = "EPjFWdd5AufqSSqeM2qN1xzybapC8G4wEGGkZwyTDt1v";
const OUT_MINT = process.env.OUT_MINT ?? "Xsc9qvGR1efVDFGLrVsmkzv3qi45LTBjeUKSPmx9qEh"; // NVDAx
const OUT_DECIMALS = Number(process.env.OUT_DECIMALS ?? 8);
const SIZES = process.argv.slice(2).length ? process.argv.slice(2).map(Number) : [10, 100, 1000];
const API = "https://lite-api.jup.ag/swap/v1";

const BOOK = /manifest|openbook|phoenix|serum/i;
const PROP = /solfi|humidifi|tessera|goonfi|zerofi|obric|lifinity|bisonfi|alphaq|aquifer|scorch|stabble/i;

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

async function getJson(url: string): Promise<{ status: number; json: any }> {
  for (let attempt = 0; attempt < 3; attempt++) {
    const res = await fetch(url);
    if (res.status === 429) {
      await sleep(2000);
      continue;
    }
    return { status: res.status, json: await res.json().catch(() => ({})) };
  }
  return { status: 429, json: {} };
}

type Row = {
  category: string;
  size: number;
  out: number | null;
  pricePerToken: number | null;
  impactPct: number | null;
  route: string;
  error?: string;
};

async function main() {
  const labels = await getJson(`${API}/program-id-to-label`);
  if (labels.status !== 200) throw new Error(`program-id-to-label HTTP ${labels.status}`);
  const names = [...new Set(Object.values(labels.json as Record<string, string>))].sort();

  const book = names.filter((n) => BOOK.test(n));
  const prop = names.filter((n) => !BOOK.test(n) && PROP.test(n));
  const amm = names.filter((n) => !BOOK.test(n) && !PROP.test(n));
  const categories: [string, string[] | null][] = [
    ["all", null],
    ["AMM", amm],
    ["Order book", book],
    ["Prop AMM", prop],
  ];

  console.log(`銘柄 ${OUT_MINT}（小数 ${OUT_DECIMALS} 桁）`);
  console.log(`取引所 ${names.length} 件：AMM ${amm.length} / 板 ${book.length} / Prop AMM ${prop.length}`);
  console.log(`板: ${book.join(", ") || "（なし）"}`);
  console.log(`Prop AMM: ${prop.join(", ") || "（なし）"}\n`);

  const rows: Row[] = [];
  for (const size of SIZES) {
    console.log(`── ${size} USDC ─────────────────────────────`);
    console.log("種類         受取            実効価格       価格影響   経路");
    for (const [category, dexes] of categories) {
      if (dexes && dexes.length === 0) {
        rows.push({ category, size, out: null, pricePerToken: null, impactPct: null, route: "", error: "no venues" });
        console.log(`${category.padEnd(11)}  ✗ この種類の取引所がない`);
        continue;
      }
      const url =
        `${API}/quote?inputMint=${USDC}&outputMint=${OUT_MINT}&amount=${Math.round(size * 1e6)}&slippageBps=50` +
        (dexes ? `&dexes=${encodeURIComponent(dexes.join(","))}` : "");
      const { status, json } = await getJson(url);
      if (status !== 200 || !json.outAmount) {
        const error = json?.error ?? json?.errorCode ?? `HTTP ${status}`;
        rows.push({ category, size, out: null, pricePerToken: null, impactPct: null, route: "", error: String(error) });
        console.log(`${category.padEnd(11)}  ✗ ${String(error).slice(0, 80)}`);
      } else {
        const out = Number(json.outAmount) / 10 ** OUT_DECIMALS;
        const pricePerToken = size / out;
        const impactPct = Number(json.priceImpactPct) * 100;
        const route = (json.routePlan ?? []).map((r: any) => r.swapInfo?.label).filter(Boolean).join(" → ");
        rows.push({ category, size, out, pricePerToken, impactPct, route });
        console.log(
          `${category.padEnd(11)}  ${out.toFixed(6).padStart(12)}  ${pricePerToken.toFixed(4).padStart(12)}  ${impactPct
            .toFixed(3)
            .padStart(7)}%   ${route}`,
        );
      }
      await sleep(1200);
    }
    console.log("");
  }

  // 実際の経路に出てきた取引所名と、その分類（分類の目視確認用）
  const used = [...new Set(rows.flatMap((r) => (r.route ? r.route.split(" → ") : [])))];
  console.log("経路に出てきた取引所と分類:");
  for (const n of used) console.log(`  ${n}  → ${BOOK.test(n) ? "Order book" : PROP.test(n) ? "Prop AMM" : "AMM"}`);

  mkdirSync("research/data", { recursive: true });
  const file = `research/data/venues-${OUT_MINT.slice(0, 6)}-${new Date().toISOString().replace(/[:.]/g, "-")}.json`;
  writeFileSync(file, JSON.stringify({ mint: OUT_MINT, decimals: OUT_DECIMALS, at: new Date().toISOString(), book, prop, rows }, null, 2));
  console.log(`\n保存: ${file}`);
}

main().catch((e) => {
  console.error(e);
  process.exit(1);
});
