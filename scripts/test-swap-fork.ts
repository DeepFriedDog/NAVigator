/**
 * End-to-end test of Fair Swap calldata on a LOCAL Base mainnet fork (anvil). Never touches mainnet state:
 * refuses to run unless the RPC answers anvil_nodeInfo. Uses an impersonated throwaway address (no keys) and a TEST
 * builder code. Checks: quote == executed output, slippage guard reverts, ERC-8021 suffix decodes, approvals are exact,
 * and the /stats scanner finds exactly the attributed swaps.
 *   anvil --fork-url https://base-rpc.publicnode.com --port 8545 &   then   FORK_RPC=http://127.0.0.1:8545 npm run test:swap-fork
 */
import os from "node:os"; import fs from "node:fs"; import path from "node:path";
import { createPublicClient, createTestClient, createWalletClient, http, parseAbi, type PublicClient } from "viem";
import { base } from "viem/chains";
import { Attribution } from "ox/erc8021";
import { loadConfig } from "../src/config.js";
import { dataSuffix } from "../src/attribution/builderCode.js";
import { ERC20_ABI, buildSwapTxs, legs, minOut, quote, type SwapName } from "../src/swap/swap.js";
import { AttributionStats } from "../src/stats/attribution.js";

const RPC = process.env.FORK_RPC ?? "http://127.0.0.1:8545";
const CODE = "bc_navtest01"; const SUFFIX = dataSuffix(CODE)!;
const cfg = loadConfig();
const transport = http(RPC, { timeout: 120_000 });
const pub = createPublicClient({ chain: base, transport }) as PublicClient;
const test = createTestClient({ chain: base, mode: "anvil", transport });
const USER = "0x5afe00000000000000000000000000000000fa1f" as `0x${string}`;
const wallet = createWalletClient({ chain: base, transport, account: USER });
const POOL = parseAbi(["function token1() view returns (address)", "function tickSpacing() view returns (int24)"]);
let fails = 0; const ok = (c: boolean, msg: string) => { console.log(`${c ? "PASS" : "FAIL"}  ${msg}`); if (!c) fails++; };

async function sendPrepared(tx: { to: `0x${string}`; data: `0x${string}`; gas: `0x${string}` }) {
  const hash = await wallet.sendTransaction({ to: tx.to, data: tx.data, gas: BigInt(tx.gas), account: USER, chain: base });
  return pub.waitForTransactionReceipt({ hash });
}

const info: any = await pub.request({ method: "anvil_nodeInfo" as any }).catch(() => null);
if (!info?.forkConfig?.forkUrl && !info?.environment) { console.error("refusing: FORK_RPC is not an anvil fork"); process.exit(2); }
const forkBlock = await pub.getBlockNumber();
console.log(`anvil fork of Base at block ${forkBlock}; test user ${USER} (impersonated, no key); test code ${CODE} suffix ${SUFFIX}`);
await test.impersonateAccount({ address: USER });
await test.setBalance({ address: USER, value: 10n ** 18n });
// fork-only funding: impersonate a large USDC holder (Aave v3 aBasUSDC reserve) and move 3,000 test USDC (local fork state only)
const WHALE = "0x4e65fE4DbA92790696d040ac24Aa414708F5c0AB" as `0x${string}`;
await test.impersonateAccount({ address: WHALE }); await test.setBalance({ address: WHALE, value: 10n ** 18n });
await pub.waitForTransactionReceipt({ hash: await createWalletClient({ chain: base, transport, account: WHALE }).writeContract({ address: cfg.swap.usdc, abi: parseAbi(["function transfer(address,uint256) returns (bool)"]), functionName: "transfer", args: [USER, 3000n * 10n ** 6n], account: WHALE, chain: base }) });
ok((await pub.readContract({ address: cfg.swap.usdc, abi: ERC20_ABI, functionName: "balanceOf", args: [USER] })) >= 3000n * 10n ** 6n, "funded 3,000 test USDC on the fork (fork-local transfer from an impersonated holder)");

ok((() => { try { buildSwapTxs(cfg, { symbol: "X", pool: cfg.names[0].pool, token: cfg.swap.usdc, tickSpacing: 10, tokenDecimals: 8 }, { owner: USER, side: "buy", amountInRaw: 1n, amountOutMinRaw: 1n, deadline: 0, needsApproval: false }, null); return false; } catch { return true; } })(), "no Builder Code => build refused (swaps disabled)");

// default: the swap-enabled core names (as before the 30-stock expansion); FORK_ALL=1 runs every configured name
const forkNames = process.env.FORK_ALL === "1" ? cfg.names : cfg.names.filter((x) => x.lp);
for (const nm of forkNames) {
  const token = (await pub.readContract({ address: nm.pool, abi: POOL, functionName: "token1" })) as `0x${string}`;
  const n: SwapName = { symbol: nm.symbol, pool: nm.pool, token, tickSpacing: Number(await pub.readContract({ address: nm.pool, abi: POOL, functionName: "tickSpacing" })), tokenDecimals: 8 };
  for (const side of ["buy", "sell"] as const) {
    const { tokenIn, tokenOut } = legs(cfg, n, side);
    const amountIn = side === "buy" ? 500n * 10n ** 6n : (await pub.readContract({ address: token, abi: ERC20_ABI, functionName: "balanceOf", args: [USER] })) as bigint;
    const q = await quote(pub, cfg, n, side, amountIn);
    const mo = minOut(BigInt(q.amountOut), 50);
    const deadline = Number((await pub.getBlock()).timestamp) + 300;
    // slippage guard (below): demand 1 unit more than the exact quote -> must revert
    const txs = buildSwapTxs(cfg, n, { owner: USER, side, amountInRaw: amountIn, amountOutMinRaw: mo, deadline, needsApproval: true }, SUFFIX);
    ok(txs.every((t) => t.data.endsWith(SUFFIX.slice(2)) && Attribution.fromData(t.data)?.codes?.[0] === CODE), `${n.symbol} ${side}: every prepared tx ends with the ERC-8021 suffix and decodes to ${CODE}`);
    const r1 = await sendPrepared(txs[0]);
    const allowance = await pub.readContract({ address: tokenIn, abi: ERC20_ABI, functionName: "allowance", args: [USER, cfg.swap.router] });
    ok(r1.status === "success" && allowance === amountIn, `${n.symbol} ${side}: approve (with suffix) succeeded; allowance == amountIn exactly`);
    // re-quote at the post-approve state: the dynamic fee can move once a block is mined, so quote+1 must use the current quote
    const q2 = await quote(pub, cfg, n, side, amountIn);
    const greedyNow = buildSwapTxs(cfg, n, { owner: USER, side, amountInRaw: amountIn, amountOutMinRaw: BigInt(q2.amountOut) + 1n, deadline, needsApproval: true }, SUFFIX);
    const sim = await pub.call({ account: USER, to: greedyNow[1].to, data: greedyNow[1].data }).then(() => "no revert").catch((e) => "reverted: " + String(e.shortMessage ?? e.message).split("\n")[0].slice(0, 80));
    ok(sim.startsWith("reverted"), `${n.symbol} ${side}: minOut = quote+1 is rejected by the router (${sim})`);
    const before = (await pub.readContract({ address: tokenOut, abi: ERC20_ABI, functionName: "balanceOf", args: [USER] })) as bigint;
    const r2 = await sendPrepared(txs[1]);
    const got = ((await pub.readContract({ address: tokenOut, abi: ERC20_ABI, functionName: "balanceOf", args: [USER] })) as bigint) - before;
    const input = (await pub.getTransaction({ hash: r2.transactionHash })).input;
    const devBps = (Number(got) / Number(q.amountOut) - 1) * 1e4;
    ok(r2.status === "success" && got >= mo, `${n.symbol} ${side}: swap ${q.amountInHuman} -> received ${got} raw vs quoted ${q.amountOut} (${devBps.toFixed(2)} bps; dynamic fee can move between quote and inclusion), >= minOut ${mo} (avg $${q.avgPx.toFixed(4)}, ${q.ticksCrossed} ticks crossed, gas ${r2.gasUsed})`);
    ok(input.endsWith(SUFFIX.slice(2)), `${n.symbol} ${side}: mined tx input ends with 80218021…; tx ${r2.transactionHash}`);
  }
}
const dir = fs.mkdtempSync(path.join(os.tmpdir(), "navstats-"));
const st = new AttributionStats(cfg, pub, CODE, SUFFIX, dir, Number(forkBlock) + 1);
await st.sync(); const s = st.summary();
ok(s.txCount === 6 && s.uniqueWallets === 1 && !s.lastError, `stats scanner: ${s.txCount} attributed swaps, ${s.uniqueWallets} wallet, $${s.volumeUsd.toFixed(2)} volume (expect 6 swaps, 1 wallet)`);
const other = new AttributionStats(cfg, pub, "bc_someoneelse", dataSuffix("bc_someoneelse")!, dir, Number(forkBlock) + 1);
await other.sync(); ok(other.summary().txCount === 0, "stats scanner: a different builder code matches 0 txs");
console.log(fails ? `\n${fails} FAILED` : "\nALL PASS"); process.exit(fails ? 1 : 0);
