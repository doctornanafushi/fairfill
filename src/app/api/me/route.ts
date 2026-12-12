import type { NextRequest } from "next/server";
import { unauthorized, walletFrom } from "@/lib/server/auth";
import { solanaStockTokens } from "@/lib/server/gateway";
import { referencePrice } from "@/lib/server/reference";
import { getMultipliers } from "@/lib/server/solana";
import { balances, ensureUser, type Balance } from "@/lib/server/trading";

/**
 * Gateway の最低送金額（ドル換算）。2026-12 時点で 1 回 5 ドル、1 ドルへの引き下げ作業中。
 * 変わったら環境変数だけ直せばよいように、画面には金額を書かず、この値で事前の警告だけ出す。
 */
const MIN_TRANSFER_USD = Number(process.env.GATEWAY_MIN_TRANSFER_USD ?? 5);

/** 残高 1 単位あたりのドル価格の目安（USDC は 1、株トークンは 基準価格 × 倍率）。取れなければ null */
async function usdPrices(list: Balance[]): Promise<Map<string, number | null>> {
  const out = new Map<string, number | null>();
  const stocks = await solanaStockTokens().catch(() => []);
  const rows = list.map((b) => ({
    b,
    tok: stocks.find((t) => (b.mint && t.mint === b.mint) || t.symbol.toUpperCase() === b.symbol.toUpperCase()),
  }));
  const mints = rows.map((r) => r.tok?.mint).filter((m): m is string => !!m);
  const mult = mints.length ? await getMultipliers(mints).catch(() => new Map<string, number>()) : new Map<string, number>();
  await Promise.all(
    rows.map(async ({ b, tok }) => {
      const key = b.symbol + b.chain;
      if (b.symbol.toUpperCase() === "USDC") return out.set(key, 1);
      if (!tok) return out.set(key, null);
      const ref = await referencePrice(tok.ticker).catch(() => null);
      out.set(key, ref ? ref.price * (mult.get(tok.mint) ?? 1) : null);
    }),
  );
  return out;
}

// ログイン中のウォレットに対応する Gateway ユーザー（入金先アドレス）と残高
export async function GET(req: NextRequest) {
  const wallet = walletFrom(req);
  if (!wallet) return unauthorized();
  try {
    const user = await ensureUser(wallet);
    const bal = await balances(user.userId);
    const prices = await usdPrices(bal.list);
    return Response.json({
      wallet,
      userId: user.userId,
      depositAddress: user.solanaAddress,
      usdc: bal.usdc,
      balances: bal.list.map((b) => ({ ...b, usdPrice: prices.get(b.symbol + b.chain) ?? null })),
      minTransferUsd: MIN_TRANSFER_USD,
      rawBalances: bal.raw,
      rawUser: user.raw, // デバッグ用（アドレスや ID のみで、秘密情報は含まない）
    });
  } catch (e: any) {
    return Response.json({ error: e?.message ?? "failed" }, { status: 500 });
  }
}
