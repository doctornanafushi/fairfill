import "server-only";
import type { TokenInfo } from "@/lib/types";
import { DANGER_PCT } from "./compare";
import { gatewayFetch, organizationId, USDC_MINT } from "./gateway";
import { referencePrice } from "./reference";
import { signerPublicKey, stamp } from "./signer";
import { memo, sleep } from "./util";

// ---------- ユーザー（ウォレットのアドレス = external_ref_id） ----------
export type GatewayUser = { userId: string; solanaAddress: string | null; raw: unknown };
const userCache = memo<GatewayUser>(60 * 60 * 1000);

/** 同じ external_ref_id なら同じユーザーが返る（冪等）。503 はウォレット準備中なので再送 */
export function ensureUser(walletPk: string): Promise<GatewayUser> {
  return userCache(walletPk, async () => {
    const org = await organizationId();
    for (let attempt = 0; attempt < 5; attempt++) {
      const { status, json } = await gatewayFetch(`/v1/account/organizations/${org}/users`, {
        method: "POST",
        body: { external_ref_id: walletPk, signer_public_key: signerPublicKey() },
      });
      if (status === 503) {
        await sleep(1500);
        continue;
      }
      const userId = json?.user_id ?? json?.id ?? json?.user?.id;
      if (!userId) throw new Error(`Create user failed: HTTP ${status} ${JSON.stringify(json).slice(0, 200)}`);
      let solanaAddress = findSolanaAddress(json);
      let raw: unknown = json;
      // 作成時のレスポンスにアドレスがなければ、ユーザーを読み直して探す
      if (!solanaAddress) {
        const got = await gatewayFetch(`/v1/account/organizations/${org}/users/${userId}`, {});
        solanaAddress = findSolanaAddress(got.json);
        raw = { create: json, get: got.json, getStatus: got.status };
      }
      return { userId, solanaAddress, raw };
    }
    throw new Error("Gateway wallets are not ready yet (503). Try again in a moment.");
  });
}

/** レスポンスのどこかにある Solana ウォレットのアドレスを探す（形が変わっても拾えるように） */
function findSolanaAddress(o: any): string | null {
  if (!o || typeof o !== "object") return null;
  if (Array.isArray(o)) {
    for (const v of o) {
      const r = findSolanaAddress(v);
      if (r) return r;
    }
    return null;
  }
  // 実際のレスポンス: wallets: [{ address, chain_family: "evm" | "solana" }]
  const chain = String(o.chain_family ?? o.chain ?? o.network ?? o.type ?? "").toLowerCase();
  if (chain.includes("solana") && typeof o.address === "string") return o.address;
  for (const [k, v] of Object.entries(o)) {
    if (/solana/i.test(k) && typeof v === "string" && /^[1-9A-HJ-NP-Za-km-z]{32,44}$/.test(v)) return v;
    if (typeof v === "object") {
      const r = findSolanaAddress(v);
      if (r) return r;
    }
  }
  return null;
}

// ---------- 残高 ----------
export type Balance = {
  symbol: string;
  amount: number;
  /** Gateway が返した数量そのもの（出金で全額を送るときに丸め誤差を出さないため） */
  amountStr: string;
  chain: string;
  mint?: string;
  assetId?: string;
};

export async function balances(userId: string): Promise<{ list: Balance[]; usdc: number; raw: unknown }> {
  const { json } = await gatewayFetch("/v1/gateway/balances", { onBehalfOf: userId });
  const rows: any[] = Array.isArray(json) ? json : json?.balances ?? json?.items ?? [];
  const list: Balance[] = rows
    .map((b) => ({
      symbol: String(b.symbol ?? b.asset?.symbol ?? b.asset_symbol ?? "?"),
      amount: Number(b.amount ?? b.balance ?? b.qty ?? b.available ?? 0),
      amountStr: String(b.amount ?? b.balance ?? b.qty ?? b.available ?? "0"),
      chain: String(b.chain ?? b.asset?.chain ?? ""),
      mint: b.address ?? b.asset?.address ?? b.mint,
      assetId: b.asset_id ?? b.asset?.id ?? undefined,
    }))
    .filter((b) => b.amount > 0);
  const usdc = list
    .filter((b) => b.symbol.toUpperCase() === "USDC" && (!b.chain || b.chain === "solana" || b.mint === USDC_MINT))
    .reduce((s, b) => s + b.amount, 0);
  return { list, usdc, raw: json };
}

// ---------- 購入（執行の直前に、もう一度見積もりを検証する） ----------
export type BuyResult = {
  orderId: string;
  status: string;
  qtyOut: number;
  pricePerShare: number;
  overpayPct: number | null;
  raw: unknown;
};

export async function buyWithGateway(userId: string, token: TokenInfo, ticker: string, amountUsdc: number): Promise<BuyResult> {
  // 1) 注文を作る（ここで見積もりと未署名ペイロードが返る）。503 は一時的なことがあるので数回やり直す
  let status = 0;
  let json: any = null;
  for (let attempt = 0; attempt < 3; attempt++) {
    ({ status, json } = await gatewayFetch("/v1/gateway/orders", {
      method: "POST",
      onBehalfOf: userId,
      body: { asset_id: token.assetId, qty: String(amountUsdc), qty_unit: "quote", side: "buy", type: "market" },
    }));
    if (status !== 503 && status !== 502) break;
    console.error(`[buy] create order ${token.symbol} $${amountUsdc}: HTTP ${status} ${JSON.stringify(json).slice(0, 400)} (retrying)`);
    await sleep(2000);
  }
  const orderId: string | undefined = json?.order_id || json?.id;
  const quote = json?.quote ?? {};
  if (!orderId) {
    console.error(`[buy] create order failed ${token.symbol} $${amountUsdc}: HTTP ${status} ${JSON.stringify(json).slice(0, 600)}`);
    const issues = (quote.issues ?? []).join(", ");
    const msg = json?.message ?? json?.code ?? "";
    throw new Error(
      issues ? `Gateway refused the order: ${issues}` : `Create order failed: HTTP ${status}${msg ? ` — ${msg}` : ""}`,
    );
  }

  // 2) ガード：この見積もりが基準価格から大きく外れていたら、署名せずに止める
  const qtyOut = Number(quote.qty_out);
  const pricePerShare = amountUsdc / (qtyOut * token.multiplier);
  const ref = await referencePrice(ticker);
  const overpayPct = ref ? (pricePerShare / ref.price - 1) * 100 : null;
  if (!qtyOut || (overpayPct !== null && overpayPct >= DANGER_PCT)) {
    throw new Error(
      `Blocked by FairFill: this quote is ${overpayPct?.toFixed(1)}% above the reference price. Nothing was signed or executed.`,
    );
  }

  // 3) 未署名ペイロードを署名鍵でスタンプ → 執行
  const payloads: unknown[] = json?.payloads ?? [];
  const signatures = await Promise.all(
    payloads.map((p: any) => stamp(typeof p === "string" ? p : p?.payload ?? p?.unsigned_payload ?? JSON.stringify(p))),
  );
  const exec = await gatewayFetch(`/v1/gateway/orders/${orderId}/execute`, {
    method: "POST",
    onBehalfOf: userId,
    body: { signatures, auth_type: "api_key" },
  });
  if (exec.status >= 400) {
    console.error(`[buy] execute failed ${orderId}: HTTP ${exec.status} ${JSON.stringify(exec.json).slice(0, 600)}`);
    const code = exec.json?.code ?? exec.json?.message ?? "";
    throw new Error(code === "quote_stale" ? "The quote expired. Please try again." : `Execute failed: HTTP ${exec.status} ${code}`);
  }

  // 4) 確定まで待つ（クロスチェーンだと pending が続くことがある）
  let final: any = exec.json;
  for (let i = 0; i < 20; i++) {
    const st = String(final?.status ?? "").toLowerCase();
    if (["complete", "completed", "filled", "failed", "rejected", "cancelled", "canceled"].includes(st)) break;
    await sleep(1500);
    final = (await gatewayFetch(`/v1/gateway/orders/${orderId}`, { onBehalfOf: userId })).json;
  }
  return { orderId, status: String(final?.status ?? "submitted"), qtyOut, pricePerShare, overpayPct, raw: final };
}

// ---------- 出金（Gateway ウォレット → ログイン中のユーザー自身のウォレット） ----------
export type WithdrawResult = {
  transferId: string;
  /** 実際に送った数量（桁数の制限で切り捨てた後） */
  qty: string;
  /** Gateway が返す実績（資産の単位）。手数料は送る資産の一部を売って払われるため、受取量は qty より少なくなる */
  sent: string | null;
  fee: string | null;
  received: string | null;
  status: string;
  txHash: string | null;
  explorerUrl: string | null;
  failureReason: string | null;
};

/**
 * Gateway の transfers API で資産を送る。流れは注文と同じ：
 * 作成（未署名ペイロードが返る）→ 署名鍵でスタンプ → 執行 → 完了までポーリング。
 * 送り先は呼び出し側で「ログイン中のウォレット」に固定する（任意のアドレスには送らない）。
 */
const decimalsOf = (q: string) => (q.includes(".") ? q.split(".")[1].length : 0);
/** 小数点以下 d 桁で切り捨て（四捨五入すると残高を超えることがあるので切り捨て） */
function truncateDecimals(q: string, d: number): string {
  if (!q.includes(".") || d < 0) return q;
  const [i, f] = q.split(".");
  const cut = f.slice(0, d).replace(/0+$/, "");
  return cut ? `${i}.${cut}` : i;
}

export async function withdraw(userId: string, assetId: string, qty: string, to: string): Promise<WithdrawResult> {
  let status = 0;
  let json: any = null;
  for (let attempt = 0; attempt < 10; attempt++) {
    const body = { asset_id: assetId, qty, qty_unit: "base", to };
    console.log("[withdraw] create transfer", body);
    ({ status, json } = await gatewayFetch("/v1/gateway/transfers", { method: "POST", onBehalfOf: userId, body }));
    // 送金で使える小数の桁数は、トークン本来の桁数より少ないことがある → 1桁ずつ切り捨てて送り直す
    if (status === 400 && json?.code === "invalid_qty_precision") {
      const shorter = truncateDecimals(qty, decimalsOf(qty) - 1);
      if (shorter === qty || Number(shorter) <= 0) break;
      qty = shorter;
      continue;
    }
    if (status !== 503 && status !== 502 && status !== 409) break;
    console.error(`[withdraw] create transfer: HTTP ${status} ${JSON.stringify(json).slice(0, 400)} (retrying)`);
    await sleep(2000);
  }
  const transferId: string | undefined = json?.id;
  if (!transferId) {
    console.error(`[withdraw] create transfer failed: HTTP ${status} ${JSON.stringify(json).slice(0, 600)}`);
    const code = String(json?.code ?? "");
    if (code === "amount_below_minimum")
      throw new Error(
        "This is below Gateway's minimum transfer size. Small positions can't be withdrawn on their own yet.",
      );
    if (code === "insufficient_balance") throw new Error("Not enough balance in your Gateway wallet for this withdrawal.");
    if (status === 503 || status === 502)
      throw new Error(
        "Gateway's transfer service is unavailable for this asset right now (Ondo tokens may only move during US market hours). Nothing was sent — please try again later.",
      );
    throw new Error(`Withdrawal could not be created: HTTP ${status} ${code || json?.message || ""}`.trim());
  }

  let final: any = json;
  if (String(json?.status) === "awaiting_signature") {
    const payloads: any[] = json?.payloads ?? [];
    const signatures = await Promise.all(
      payloads.map((p) => stamp(typeof p === "string" ? p : p?.payload ?? JSON.stringify(p))),
    );
    const exec = await gatewayFetch(`/v1/gateway/transfers/${transferId}/execute`, {
      method: "POST",
      onBehalfOf: userId,
      body: { signatures, auth_type: "api_key" },
    });
    if (exec.status >= 400) {
      console.error(`[withdraw] execute failed ${transferId}: HTTP ${exec.status} ${JSON.stringify(exec.json).slice(0, 600)}`);
      throw new Error(`Withdrawal failed to execute: HTTP ${exec.status} ${exec.json?.code ?? exec.json?.message ?? ""}`.trim());
    }
    final = exec.json;
  }

  // 結果が分からないときは pending が返る。再署名はせず、完了か失敗までポーリングする
  for (let i = 0; i < 25; i++) {
    const st = String(final?.status ?? "");
    if (st === "completed" || st === "failed") break;
    await sleep(1500);
    final = (await gatewayFetch(`/v1/gateway/transfers/${transferId}`, { onBehalfOf: userId })).json ?? final;
  }
  return {
    transferId,
    qty,
    sent: final?.sent ?? null,
    fee: final?.fee ?? null,
    received: final?.received ?? null,
    status: String(final?.status ?? "pending"),
    txHash: final?.tx_hash || null,
    explorerUrl: final?.explorer_url || null,
    failureReason: final?.failure_reason || null,
  };
}
