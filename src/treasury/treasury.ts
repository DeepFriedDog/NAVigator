/**
 * x402 treasury, read from chain (real numbers only). Revenue = USDC Transfer logs into the x402 payTo address, scanned
 * incrementally (cursor saved after each chunk in PERSIST_DIR/treasury); payments this server settled are tagged x402 by
 * their settlement tx hash. Holdings = balanceOf(payTo) for USDC and every supported stock token, valued at fair.
 * The "next buy" is a PLAN only: the server holds no key and never buys. Converting revenue into stocks needs the
 * owner's go and a signer for the treasury wallet.
 */
import fs from "node:fs";
import path from "node:path";
import { parseAbiItem, toEventSelector, type PublicClient } from "viem";

const TRANSFER = parseAbiItem("event Transfer(address indexed from, address indexed to, uint256 value)");
const BAL = [{ type: "function", name: "balanceOf", stateMutability: "view", inputs: [{ type: "address" }], outputs: [{ type: "uint256" }] }] as const;
/** auth = the transfer used an EIP-3009 authorization (USDC AuthorizationUsed in the same tx), as x402 "exact" payments do; undefined until read. */
export interface Inflow { tx: string; block: number; ts: number | null; from: string; usd: number; x402: boolean; auth?: boolean }
const AUTH_USED = toEventSelector("AuthorizationUsed(address,bytes32)");
interface St { cursor: number; inflows: Inflow[]; settled: { tx: string; t: number; payer: string | null; usd: number }[]; holdings: { t: number; usdc: number; tokens: Record<string, number> } | null }

export class Treasury {
  st: St; file: string; busy = false; lastErr: string | null = null; lastInflowSync = 0; private inflowP: Promise<void> | null = null;
  constructor(private rpc: PublicClient, private usdc: `0x${string}`, readonly payTo: `0x${string}`, dir: string, private startBlock: number, private chunk = 5000) {
    this.file = path.join(dir, "treasury", `${payTo.toLowerCase()}.json`);
    let s: St | null = null; try { s = JSON.parse(fs.readFileSync(this.file, "utf8")); } catch { }
    this.st = s ?? { cursor: startBlock - 1, inflows: [], settled: [], holdings: null };
  }
  private save() { fs.mkdirSync(path.dirname(this.file), { recursive: true }); const tmp = this.file + ".tmp"; fs.writeFileSync(tmp, JSON.stringify(this.st)); fs.renameSync(tmp, this.file); }
  /** Called by the x402 route after a successful facilitator settle. */
  noteSettled(resp: any, usd: number) {
    const tx = String(resp?.transaction ?? resp?.txHash ?? "").toLowerCase(); if (!/^0x[0-9a-f]{64}$/.test(tx)) return;
    this.st.settled.push({ tx, t: Date.now(), payer: resp?.payer ?? null, usd }); if (this.st.settled.length > 20000) this.st.settled = this.st.settled.slice(-10000);
    const f = this.st.inflows.find((x) => x.tx === tx); if (f) f.x402 = true; this.save();
  }
  /** EIP-3009 check for one inflow tx (x402 exact payments emit USDC AuthorizationUsed); null when the receipt can't be read. */
  private async authOf(tx: string): Promise<boolean | undefined> {
    try {
      const rc = await this.rpc.getTransactionReceipt({ hash: tx as `0x${string}` });
      return rc.logs.some((l) => l.address.toLowerCase() === this.usdc.toLowerCase() && l.topics[0] === AUTH_USED);
    } catch { return undefined; }
  }
  /** Incremental USDC inflow scan only (cheap: one getLogs per 5,000 blocks since the cursor). Concurrent callers share one run. */
  syncInflows(): Promise<void> {
    if (this.inflowP) return this.inflowP;
    this.inflowP = (async () => {
      try {
        const head = Number(await this.rpc.getBlockNumber());
        const settled = new Set(this.st.settled.map((s) => s.tx));
        for (let a = this.st.cursor + 1; a <= head; a += this.chunk) {
          const b = Math.min(head, a + this.chunk - 1);
          const logs = await this.rpc.getLogs({ address: this.usdc, event: TRANSFER, args: { to: this.payTo }, fromBlock: BigInt(a), toBlock: BigInt(b) });
          for (const l of logs) {
            const tx = l.transactionHash!.toLowerCase(); if (this.st.inflows.some((x) => x.tx === tx && x.block === Number(l.blockNumber))) continue;
            let ts: number | null = null; try { ts = Number((await this.rpc.getBlock({ blockNumber: l.blockNumber! })).timestamp); } catch { }
            this.st.inflows.push({ tx, block: Number(l.blockNumber), ts, from: String(l.args.from), usd: Number(l.args.value) / 1e6, x402: settled.has(tx), auth: await this.authOf(tx) });
          }
          this.st.cursor = b; this.save();
        }
        // backfill the EIP-3009 flag for inflows recorded before it existed (a few receipts per run)
        let n = 0;
        for (const f of this.st.inflows) { if (f.auth !== undefined || n >= 25) continue; n++; f.auth = await this.authOf(f.tx); }
        if (n) this.save();
        this.lastInflowSync = Date.now(); this.lastErr = null;
      } catch (e: any) { this.lastErr = String(e?.shortMessage ?? e?.message ?? e).slice(0, 160); }
      finally { this.inflowP = null; }
    })();
    return this.inflowP;
  }
  async sync(tokens: { symbol: string; token: `0x${string}` }[]) {
    if (this.busy) return; this.busy = true;
    try {
      const bal = async (t: `0x${string}`) => Number(await this.rpc.readContract({ address: t, abi: BAL, functionName: "balanceOf", args: [this.payTo] }));
      const readHoldings = async () => {
        const toks: Record<string, number> = {};
        for (const t of tokens) { try { const v = await bal(t.token); if (v > 0) toks[t.symbol] = v; } catch { } }
        this.st.holdings = { t: Date.now(), usdc: (await bal(this.usdc)) / 1e6, tokens: toks };
      };
      if (!this.st.holdings) { await readHoldings(); this.save(); } // show balances before the inflow backfill finishes
      await this.syncInflows();
      const err = this.lastErr;
      await readHoldings();
      this.save(); this.lastErr = err;
    } catch (e: any) { this.lastErr = String(e?.shortMessage ?? e?.message ?? e).slice(0, 160); }
    finally { this.busy = false; }
  }
  summary(snap: any, decimalsOf: (sym: string) => number) {
    const inflows = [...this.st.inflows].sort((a, b) => b.block - a.block);
    const x402 = inflows.filter((f) => f.x402), other = inflows.filter((f) => !f.x402);
    const h = this.st.holdings;
    const stocks = h ? Object.entries(h.tokens).map(([sym, raw]) => { const n = snap?.names?.find((x: any) => x.symbol === sym); const qty = raw / 10 ** decimalsOf(sym); const px = n?.fair?.price ?? n?.dexMid ?? null; return { symbol: sym, qty, fair: px, valueUsd: px != null ? Math.round(qty * px * 100) / 100 : null }; }) : [];
    const stockUsd = stocks.reduce((s, x) => s + (x.valueUsd ?? 0), 0);
    const sum = (a: Inflow[]) => Math.round(a.reduce((s, f) => s + f.usd, 0) * 1e6) / 1e6;
    return {
      payTo: this.payTo, scannedThroughBlock: this.st.cursor, error: this.lastErr,
      revenue: { x402Payments: x402.length, x402Usd: sum(x402), settledByThisServer: this.st.settled.length, otherInflows: other.length, otherInflowUsd: sum(other), totalInflowUsd: sum(inflows) },
      holdings: h ? { at: new Date(h.t).toISOString(), usdc: h.usdc, stocks, stockValueUsd: Math.round(stockUsd * 100) / 100, totalUsd: Math.round((h.usdc + stockUsd) * 100) / 100 } : null,
      inflows: inflows.slice(0, 50).map((f) => ({ ...f, from: `${f.from.slice(0, 6)}…${f.from.slice(-4)}` })),
    };
  }
}

/** What the treasury would buy next (plan only, never executed): the stock with the best all-in price vs fair. */
export function nextBuyPlan(usdc: number, edges: Record<string, { netBps: number; execGapBps: number | null; skip?: string }>, minUsd: number, origin: string) {
  const rows = Object.entries(edges).filter(([, e]) => !e.skip && e.execGapBps != null).sort(([, a], [, b]) => a.execGapBps! - b.execGapBps!);
  const pick = rows[0];
  const ready = usdc >= minUsd;
  return { status: ready ? "ready, waiting for the owner's go" : `accumulating: buys start at $${minUsd} USDC`, usdcAvailable: usdc, minUsd,
    candidate: pick ? { symbol: pick[0], execGapBps: pick[1].execGapBps, swapUrl: `${origin}/swap?symbol=${encodeURIComponent(pick[0])}&side=buy&amount=${Math.max(1, Math.floor(usdc))}` } : null,
    rule: "Buy the stock whose exact $1,000 buy price is furthest below fair (paper ledger quote), through Fair Swap with the Builder Code. Never automatic: each buy needs the owner's explicit go and a signer for the treasury wallet.",
    needs: ["owner's go for each buy (real money)", "a signer for the treasury wallet (the server holds no key)"] };
}
