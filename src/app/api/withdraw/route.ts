import type { NextRequest } from "next/server";
import { unauthorized, walletFrom } from "@/lib/server/auth";
import { getAssets } from "@/lib/server/gateway";
import { balances, ensureUser, withdraw } from "@/lib/server/trading";

export const maxDuration = 60;

/**
 * Gateway ウォレットの資産を、ログイン中のユーザー自身の Solana ウォレットへ送る。
 * 送り先はセッションのウォレットに固定（リクエストで送り先は指定できない）。
 * 自分の資金を引き出すだけなので、地域による制限はかけない。
 */
export async function POST(req: NextRequest) {
  const wallet = walletFrom(req);
  if (!wallet) return unauthorized();
  const { symbol, amount } = (await req.json().catch(() => ({}))) as { symbol?: string; amount?: number | "max" };
  if (!symbol) return Response.json({ error: "symbol is required" }, { status: 400 });
  try {
    const user = await ensureUser(wallet);
    const bal = await balances(user.userId);
    const row = bal.list.find(
      (b) => b.symbol.toUpperCase() === symbol.toUpperCase() && (!b.chain || b.chain === "solana"),
    );
    if (!row) return Response.json({ error: `No ${symbol} balance on Solana to withdraw` }, { status: 400 });

    // 数量：max なら Gateway が返した文字列そのもの（丸めない）
    let qty: string;
    if (amount === "max" || amount === undefined) qty = row.amountStr;
    else {
      const n = Number(amount);
      if (!(n > 0) || n > row.amount) return Response.json({ error: `Amount must be between 0 and ${row.amountStr}` }, { status: 400 });
      qty = String(n);
    }

    // asset_id：残高に付いていなければ銘柄一覧（ミント or シンボル）から引く
    let assetId = row.assetId;
    if (!assetId) {
      const assets = await getAssets();
      const hit =
        assets.find((a) => a.chain === "solana" && row.mint && a.address === row.mint) ??
        assets.find((a) => a.chain === "solana" && String(a.symbol).toUpperCase() === row.symbol.toUpperCase());
      assetId = hit?.id;
    }
    if (!assetId) return Response.json({ error: `Could not find the Gateway asset for ${symbol}` }, { status: 500 });

    const result = await withdraw(user.userId, String(assetId), qty, wallet);
    if (result.status === "failed")
      return Response.json({ ...result, error: `Withdrawal failed: ${result.failureReason ?? "unknown reason"}` }, { status: 502 });
    return Response.json({ ...result, symbol: row.symbol, qty, to: wallet });
  } catch (e: any) {
    return Response.json({ error: e?.message ?? "failed" }, { status: 500 });
  }
}
