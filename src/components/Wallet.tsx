"use client";

import { useCallback, useEffect, useState } from "react";
import { VersionedTransaction } from "@solana/web3.js";

// Phantom（window.phantom.solana）の最小限の型
type Provider = {
  publicKey?: { toString(): string };
  connect(): Promise<{ publicKey: { toString(): string } }>;
  disconnect(): Promise<void>;
  signMessage(msg: Uint8Array, display?: string): Promise<{ signature: Uint8Array }>;
  signAndSendTransaction(tx: VersionedTransaction): Promise<{ signature: string }>;
  signTransaction(tx: VersionedTransaction): Promise<VersionedTransaction>;
};
const provider = (): Provider | null =>
  (typeof window !== "undefined" && ((window as any).phantom?.solana ?? (window as any).solana)) || null;

const toB64 = (u: Uint8Array) => btoa(String.fromCharCode(...u));
const fromB64 = (s: string) => Uint8Array.from(atob(s), (c) => c.charCodeAt(0));
const short = (a: string) => `${a.slice(0, 4)}…${a.slice(-4)}`;

export type Me = {
  wallet: string;
  userId: string;
  depositAddress: string | null;
  usdc: number;
  // usdPrice：1 単位あたりのドルの目安（株は基準価格 × 倍率。市場時間外は古いことがある）
  balances: { symbol: string; amount: number; amountStr: string; chain: string; usdPrice?: number | null }[];
  minTransferUsd?: number;
};

export type WithdrawDone = {
  symbol: string;
  qty: string;
  sent: string | null;
  fee: string | null;
  received: string | null;
  status: string;
  txHash: string | null;
  explorerUrl: string | null;
};

/** 手数料：Gateway の fee があればそれ、なければ 送った量 − 受け取った量 */
function feeOf(d: WithdrawDone): number | null {
  if (d.fee !== null && Number(d.fee) > 0) return Number(d.fee);
  if (d.received !== null && Number(d.received) > 0) return Math.max(Number(d.sent ?? d.qty) - Number(d.received), 0);
  return null;
}
const fmt = (n: number) => (n >= 1 ? n.toFixed(4) : n.toPrecision(4)).replace(/\.?0+$/, "");

export function useWallet() {
  const [me, setMe] = useState<Me | null>(null);
  const [busy, setBusy] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);

  const refresh = useCallback(async (): Promise<Me | null> => {
    const r = await fetch("/api/me");
    if (r.status === 401) {
      setMe(null);
      return null;
    }
    const j = await r.json();
    if (!r.ok) {
      setError(j.error);
      return null;
    }
    setMe(j);
    return j as Me;
  }, []);

  // 初回表示時に、すでにログイン済みなら状態を復元する
  useEffect(() => {
    let alive = true;
    fetch("/api/me")
      .then((r) => (r.ok ? r.json() : null))
      .then((j) => alive && j && setMe(j))
      .catch(() => {});
    return () => {
      alive = false;
    };
  }, []);

  async function signIn() {
    const p = provider();
    if (!p) return setError("Phantom wallet not found. Install it from phantom.com and reload.");
    setError(null);
    try {
      setBusy("Connecting…");
      let { publicKey } = await p.connect();
      const pk = publicKey.toString();
      setBusy("Sign the message in Phantom…");
      const { nonce, issuedAt } = await (await fetch("/api/auth/nonce")).json();
      // サーバーの loginMessage() と一字一句同じ文面に署名する
      const message = [
        // 「〜 wants you to sign in with your Solana account:」で始めると、Phantom が SIWS 形式として
        // 厳密に検査し、ドメインなどが足りないと「invalid formatting」で拒否する。普通の文面にする
        "Sign in to FairFill",
        "",
        `Wallet: ${pk}`,
        "",
        "Signing proves you own this wallet. It does not send a transaction or cost any fees.",
        "",
        `Nonce: ${nonce}`,
        `Issued At: ${issuedAt}`,
      ].join("\n");
      let signature: Uint8Array;
      try {
        ({ signature } = await p.signMessage(new TextEncoder().encode(message), "utf8"));
      } catch (e: any) {
        // 4100 = 前回の接続許可が切れている（ロック中・接続アプリから外された等）。接続し直して一度だけ再試行
        if (e?.code !== 4100) throw e;
        await p.disconnect().catch(() => {});
        ({ publicKey } = await p.connect());
        if (publicKey.toString() !== pk) throw new Error("The connected account changed. Please press Connect again.");
        ({ signature } = await p.signMessage(new TextEncoder().encode(message), "utf8"));
      }
      const v = await fetch("/api/auth/verify", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ publicKey: pk, message, signature: toB64(signature) }),
      });
      if (!v.ok) throw new Error((await v.json()).error);
      setBusy("Setting up your Gateway wallet…");
      await refresh();
    } catch (e: any) {
      setError(e?.message ?? "Sign-in failed");
    } finally {
      setBusy(null);
    }
  }

  async function signOut() {
    await fetch("/api/auth/logout", { method: "POST" });
    await provider()?.disconnect().catch(() => {});
    setMe(null);
  }

  async function deposit(amount: number): Promise<string | null> {
    const p = provider();
    if (!p) return null;
    setError(null);
    try {
      setBusy("Building the deposit transaction…");
      const r = await fetch("/api/deposit", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ amount }),
      });
      const j = await r.json();
      if (!r.ok) throw new Error(j.error);
      setBusy("Approve the transfer in Phantom…");
      const tx = VersionedTransaction.deserialize(fromB64(j.transaction));
      // 署名だけ Phantom に任せ、送信と着地の確認はサーバーが再送しながら行う（混雑時に捨てられないように）
      // リロードやサーバー再起動の後は Phantom 側の接続が切れていることがある → 署名の前につなぎ直す
      const { publicKey } = await p.connect();
      if (me && publicKey.toString() !== me.wallet)
        throw new Error("Phantom is on a different account than the one you signed in with. Switch accounts or sign in again.");
      const signed = await p.signTransaction(tx);
      setBusy("Sending to Solana and waiting for confirmation…");
      const sent = await fetch("/api/deposit/send", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ transaction: toB64(signed.serialize()) }),
      });
      const sj = await sent.json();
      if (!sent.ok || !sj.landed)
        throw new Error(`The deposit did not land on Solana (${sj.error ?? "unknown"}). No funds moved — please try again.`);
      const signature: string = sj.signature;
      setBusy("Confirmed on Solana. Waiting for Gateway to credit it…");
      const before = me?.usdc ?? 0;
      for (let i = 0; i < 20; i++) {
        await new Promise((res) => setTimeout(res, 3000));
        const now = await refresh();
        if (now && now.usdc > before) break; // 残高に反映されたら終了
      }
      return signature;
    } catch (e: any) {
      setError(e?.message ?? "Deposit failed");
      return null;
    } finally {
      setBusy(null);
    }
  }

  async function withdraw(symbol: string, amount: number | "max"): Promise<WithdrawDone | null> {
    setError(null);
    try {
      setBusy(`Withdrawing ${symbol} to your wallet…`);
      const r = await fetch("/api/withdraw", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ symbol, amount }),
      });
      const j = await r.json();
      if (!r.ok) throw new Error(j.error ?? "Withdrawal failed");
      await refresh();
      return j as WithdrawDone;
    } catch (e: any) {
      setError(e?.message ?? "Withdrawal failed");
      return null;
    } finally {
      setBusy(null);
    }
  }

  return { me, busy, error, setError, signIn, signOut, deposit, withdraw, refresh };
}

export function WalletPanel({ w }: { w: ReturnType<typeof useWallet> }) {
  const [amount, setAmount] = useState(2);
  const [lastTx, setLastTx] = useState<string | null>(null);
  const [wdSymbol, setWdSymbol] = useState<string>("");
  const [wdAmount, setWdAmount] = useState<string>("");
  const [wdConfirm, setWdConfirm] = useState(false);
  const [wdDone, setWdDone] = useState<WithdrawDone | null>(null);

  if (!w.me) {
    return (
      <div className="flex flex-wrap items-center justify-between gap-3 rounded-xl border border-border bg-surface-1 p-4">
        <p className="text-sm text-ink-2">
          Connect a Solana wallet to buy through True Markets Gateway. Signing in is a free message signature.
        </p>
        <button
          onClick={w.signIn}
          disabled={!!w.busy}
          className="rounded-lg border border-accent px-4 py-2 text-sm text-ink hover:bg-accent/10 disabled:opacity-50"
        >
          {w.busy ?? "Connect Phantom"}
        </button>
        {w.error && <p className="w-full text-sm text-crit">⛔ {w.error}</p>}
      </div>
    );
  }

  const me = w.me;
  return (
    <div className="space-y-3 rounded-xl border border-border bg-surface-1 p-4">
      <div className="flex flex-wrap items-center justify-between gap-3">
        <div className="text-sm">
          <span className="text-ink-3">Wallet </span>
          <span className="num">{short(me.wallet)}</span>
          <span className="mx-2 text-ink-3">·</span>
          <span className="text-ink-3">Gateway balance </span>
          <span className="num text-ink">{me.usdc.toFixed(2)} USDC</span>
          {me.balances
            .filter((b) => b.symbol.toUpperCase() !== "USDC")
            .map((b) => (
              <span key={b.symbol + b.chain} className="num ml-3 text-ink-2">
                {b.amount.toFixed(6)} {b.symbol}
              </span>
            ))}
        </div>
        <div className="flex items-center gap-2">
          <button onClick={() => w.refresh()} className="rounded-md border border-border px-2.5 py-1 text-xs text-ink-2 hover:text-ink">
            Refresh
          </button>
          <button onClick={w.signOut} className="rounded-md border border-border px-2.5 py-1 text-xs text-ink-2 hover:text-ink">
            Sign out
          </button>
        </div>
      </div>

      <div className="flex flex-wrap items-center gap-3 text-sm">
        <span className="text-ink-3">Deposit USDC to your Gateway wallet</span>
        {me.depositAddress && <span className="num text-xs text-ink-3">({short(me.depositAddress)})</span>}
        <input
          type="number"
          min={0.1}
          step={0.1}
          value={amount}
          onChange={(e) => setAmount(Number(e.target.value))}
          className="num w-24 rounded-md border border-border bg-surface-2 px-2 py-1 outline-none focus:border-accent"
          aria-label="Deposit amount"
        />
        <button
          onClick={async () => setLastTx(await w.deposit(amount))}
          disabled={!!w.busy || !me.depositAddress}
          className="rounded-md bg-accent px-3 py-1.5 text-white disabled:opacity-50"
        >
          {w.busy ?? "Deposit"}
        </button>
        {lastTx && (
          <a
            className="text-xs text-accent underline"
            href={`https://solscan.io/tx/${lastTx}`}
            target="_blank"
            rel="noreferrer"
          >
            View transaction
          </a>
        )}
      </div>
      {(() => {
        const assets = me.balances.filter((b) => !b.chain || b.chain === "solana");
        if (!assets.length) return null;
        const sel = assets.find((b) => b.symbol === wdSymbol) ?? assets[0];
        const isMax = wdAmount === "" || Number(wdAmount) >= sel.amount;
        const shown = isMax ? sel.amountStr : wdAmount;
        // 最低送金額を下回りそうなら、送る前に知らせる（判定は Gateway 側。ここは目安）
        const estUsd = sel.usdPrice ? Number(shown) * sel.usdPrice : null;
        const belowMin = estUsd !== null && me.minTransferUsd !== undefined && estUsd < me.minTransferUsd;
        return (
          <div className="flex flex-wrap items-center gap-3 border-t border-border/60 pt-3 text-sm">
            <span className="text-ink-3">Withdraw to your wallet</span>
            <select
              value={sel.symbol}
              onChange={(e) => {
                setWdSymbol(e.target.value);
                setWdAmount("");
                setWdConfirm(false);
              }}
              className="num rounded-md border border-border bg-surface-2 px-2 py-1 outline-none focus:border-accent"
              aria-label="Asset to withdraw"
            >
              {assets.map((b) => (
                <option key={b.symbol} value={b.symbol}>
                  {b.symbol} ({b.amountStr})
                </option>
              ))}
            </select>
            <input
              type="number"
              min={0}
              step="any"
              placeholder={sel.amountStr}
              value={wdAmount}
              onChange={(e) => {
                setWdAmount(e.target.value);
                setWdConfirm(false);
              }}
              className="num w-32 rounded-md border border-border bg-surface-2 px-2 py-1 outline-none focus:border-accent"
              aria-label="Withdraw amount"
            />
            <button
              onClick={() => setWdAmount("")}
              className="rounded-md border border-border px-2 py-1 text-xs text-ink-2 hover:text-ink"
            >
              Max
            </button>
            {!wdConfirm ? (
              <button
                onClick={() => {
                  setWdDone(null);
                  setWdConfirm(true);
                }}
                disabled={!!w.busy}
                className="rounded-md border border-accent px-3 py-1.5 text-ink hover:bg-accent/10 disabled:opacity-50"
              >
                Withdraw
              </button>
            ) : (
              <span className="flex flex-wrap items-center gap-2">
                <span className="text-ink-2">
                  Send <span className="num">{shown} {sel.symbol}</span> to <span className="num">{short(me.wallet)}</span>?{" "}
                  <span className="text-xs text-ink-3">Gateway&apos;s transfer fee is taken from this amount.</span>
                </span>
                <button
                  onClick={async () => {
                    setWdConfirm(false);
                    setWdDone(await w.withdraw(sel.symbol, isMax ? "max" : Number(wdAmount)));
                    setWdAmount("");
                  }}
                  disabled={!!w.busy}
                  className="rounded-md bg-accent px-3 py-1.5 text-white disabled:opacity-50"
                >
                  {w.busy ?? "Confirm"}
                </button>
                <button onClick={() => setWdConfirm(false)} className="text-xs text-ink-3 hover:text-ink">
                  Cancel
                </button>
              </span>
            )}
            {estUsd !== null && (
              <span className={`text-xs ${belowMin ? "text-warn" : "text-ink-3"}`}>
                ≈ <span className="num">${estUsd.toFixed(2)}</span>
                {belowMin && " — likely below Gateway's minimum transfer size, so Gateway may reject it. Try a larger amount."}
              </span>
            )}
            {wdDone && (
              <span className="text-xs text-ink-2">
                {wdDone.status === "completed" ? "✓ Sent" : `Status: ${wdDone.status}`} {wdDone.qty} {wdDone.symbol}
                {(() => {
                  const f = feeOf(wdDone);
                  const got = wdDone.received !== null && Number(wdDone.received) > 0 ? Number(wdDone.received) : null;
                  return (
                    <>
                      {f !== null && (
                        <>
                          {" · "}fee <span className="num">{fmt(f)} {wdDone.symbol}</span>
                        </>
                      )}
                      {got !== null && (
                        <>
                          {" · "}you received <span className="num text-ink">{fmt(got)} {wdDone.symbol}</span>
                        </>
                      )}
                    </>
                  );
                })()}
                {(wdDone.explorerUrl || wdDone.txHash) && (
                  <>
                    {" · "}
                    <a
                      className="text-accent underline"
                      href={wdDone.explorerUrl ?? `https://solscan.io/tx/${wdDone.txHash}`}
                      target="_blank"
                      rel="noreferrer"
                    >
                      View transaction
                    </a>
                  </>
                )}
              </span>
            )}
          </div>
        );
      })()}
      {me.balances.some((b) => !b.chain || b.chain === "solana") && (
        <p className="text-xs text-ink-3">
          Withdrawals go only to the wallet you signed in with. Gateway has a minimum transfer size (checked on its dollar
          value — we warn you before sending if an amount looks too small), and its transfer fee is deducted, so you
          receive slightly less than you send.
        </p>
      )}
      {!me.depositAddress && (
        <p className="text-xs text-warn">
          ⚠ Gateway did not return a Solana deposit address for this user yet. Open /api/me to inspect the response.
        </p>
      )}
      <p className="text-xs text-ink-3">
        Your Gateway wallet needs two approvals to move funds — FairFill&apos;s signer and True Markets — so neither side can
        move it alone.
      </p>
      {w.error && <p className="text-sm text-crit">⛔ {w.error}</p>}
    </div>
  );
}
