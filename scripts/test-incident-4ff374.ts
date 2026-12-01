/**
 * Regression test for the first real-money Fair Swap attempt (2026-12-01, tx 0x4ff37421…, Base block 64,630,190).
 * LOCAL anvil fork only (refuses otherwise); impersonated addresses, no keys, nothing touches mainnet.
 *  1. Replays the exact mined tx (MetaMask relayer -> DelegationManager.redeemDelegations) at its own block: it is the
 *     user's USDC *approval* (+ 0.103603 USDC network fee paid in USDC). It succeeds; no swap was in it.
 *  2. On that post-approval state, the user's swap fails with "IG" when the gas limit is set the way a relayer / tight
 *     estimator sets it, and succeeds with NAVigator's explicit 750k limit.
 *  3. At block 64,650,183 (after the approval, before the user added ETH and made the first real swap 0xbc319f…; pinned so
 *     later wallet activity can't change the result; FORK_STEP3_BLOCK=latest to use the head), the fixed flow (explicit 750k gas, exact approval already in place) succeeds from the
 *     user's address, and the gas pre-flight flags the 0-ETH wallet (the fix blocks that path before any approval).
 *   anvil --fork-url <archive-capable Base RPC> --port 8545 &   then   FORK_RPC=http://127.0.0.1:8545 npx tsx scripts/test-incident-4ff374.ts
 */
import { createPublicClient, createTestClient, createWalletClient, http, parseAbi, type PublicClient } from "viem";
import { base } from "viem/chains";
import { Attribution } from "ox/erc8021";
import { loadConfig } from "../src/config.js";
import { dataSuffix } from "../src/attribution/builderCode.js";
import { ERC20_ABI, GAS, HOOK_MIN_GASLEFT, buildSwapTxs, decodeRevert, gasCheck, minOut, quote, whyReverted, type SwapName } from "../src/swap/swap.js";

const RPC = process.env.FORK_RPC ?? "http://127.0.0.1:8545";
const UPSTREAM = process.env.FORK_UPSTREAM ?? "https://base-rpc.publicnode.com";
const TX = "0x4ff37421a143be47e4da4552119f4444edb716b38ca416572e18ea1e049769e6" as const;
const USER = "0x591654510ad50e9ee108b9b44a0ee4a9875f3e74" as `0x${string}`;
const CODE = "bc_xb92aqgn"; const SUFFIX = dataSuffix(CODE)!;
const cfg = loadConfig();
const transport = http(RPC, { timeout: 180_000 });
const pub = createPublicClient({ chain: base, transport }) as PublicClient;
const test = createTestClient({ chain: base, mode: "anvil", transport });
const up = createPublicClient({ chain: base, transport: http(UPSTREAM) }) as PublicClient;
let fails = 0; const ok = (c: boolean, msg: string) => { console.log(`${c ? "PASS" : "FAIL"}  ${msg}`); if (!c) fails++; };
const POOL = parseAbi(["function token1() view returns (address)", "function tickSpacing() view returns (int24)"]);

const info: any = await pub.request({ method: "anvil_nodeInfo" as any }).catch(() => null);
if (!info?.forkConfig?.forkUrl && !info?.environment) { console.error("refusing: FORK_RPC is not an anvil fork"); process.exit(2); }

const orig = await up.getTransaction({ hash: TX }); const origRc = await up.getTransactionReceipt({ hash: TX });
const nm = cfg.names.find((n) => n.symbol === "NVDAc")!;
async function nvda(): Promise<SwapName> {
  const token = (await pub.readContract({ address: nm.pool, abi: POOL, functionName: "token1" })) as `0x${string}`;
  return { symbol: nm.symbol, pool: nm.pool, token, tickSpacing: Number(await pub.readContract({ address: nm.pool, abi: POOL, functionName: "tickSpacing" })), tokenDecimals: 8 };
}
const usdc = (a: `0x${string}`, fn: "balanceOf" | "allowance", args: any[]) => pub.readContract({ address: cfg.swap.usdc, abi: ERC20_ABI, functionName: fn, args: args as any }) as Promise<bigint>;
async function send(from: `0x${string}`, to: `0x${string}`, data: `0x${string}`, gas: bigint, extra: Record<string, unknown> = {}) {
  await test.impersonateAccount({ address: from });
  const w = createWalletClient({ chain: base, transport, account: from });
  const hash = await w.sendTransaction({ to, data, gas, gasPrice: await pub.getGasPrice(), account: from, chain: base, ...extra } as any);
  return pub.waitForTransactionReceipt({ hash });
}

// ---------- 1. replay the exact tx at its own block ----------
await test.reset({ jsonRpcUrl: UPSTREAM, blockNumber: origRc.blockNumber - 1n });
console.log(`fork at block ${await pub.getBlockNumber()} (tx block ${origRc.blockNumber} - 1); original: status ${origRc.status}, gas ${origRc.gasUsed}/${orig.gas}, to ${orig.to}`);
ok(origRc.status === "success", "on mainnet the tx itself succeeded (status 1): it is not a failed swap");
const before = { bal: await usdc(cfg.swap.usdc, "balanceOf", [USER]), alw: await usdc(cfg.swap.usdc, "allowance", [USER, cfg.swap.router]) };
await test.setBalance({ address: orig.from, value: 10n ** 18n });
const auth = (orig as any).authorizationList as any[] | undefined;
ok(orig.type === "eip7702" && auth?.[0]?.address?.toLowerCase() === "0x63c0c19a282a1b52b07dd5a65b58948a07dae32b", `it was an EIP-7702 tx: MetaMask upgraded ${USER} to its smart account (delegate ${auth?.[0]?.address}) in this same tx`);
const rp = await send(orig.from, orig.to!, orig.input, orig.gas, auth ? { authorizationList: auth } : {});
const after = { bal: await usdc(cfg.swap.usdc, "balanceOf", [USER]), alw: await usdc(cfg.swap.usdc, "allowance", [USER, cfg.swap.router]) };
ok(rp.status === "success", `replay of the exact calldata at the same block succeeds (gas ${rp.gasUsed}, mainnet ${origRc.gasUsed})`);
ok(after.alw === 10_000_000n && before.alw === 0n, `it is the exact-amount approval: router allowance ${before.alw} -> ${after.alw} (10 USDC)`);
ok(before.bal - after.bal === 103_603n, `plus a 0.103603 USDC network fee paid in USDC to the relayer (balance ${before.bal} -> ${after.bal}); no NVDAc moved`);
ok(orig.input.toLowerCase().includes(SUFFIX.slice(2).toLowerCase()), "the approval calldata inside the relayed batch carries the bc_xb92aqgn suffix (suffix did not break decoding)");

// ---------- 2. the swap on the post-approval state: relayer-style gas vs explicit 750k ----------
const n = await nvda();
const amountIn = 10_000_000n;
const q = await quote(pub, cfg, n, "buy", amountIn);
const mo = minOut(BigInt(q.amountOut), 50);
const deadline = Number((await pub.getBlock()).timestamp) + 300;
const [sw] = buildSwapTxs(cfg, n, { owner: USER, side: "buy", amountInRaw: amountIn, amountOutMinRaw: mo, deadline, needsApproval: false }, SUFFIX);
await test.setBalance({ address: USER, value: 10n ** 15n }); // fork-only: lets the impersonated user pay gas directly (on mainnet the relayer paid)
const snap = await test.snapshot();
const good = await send(USER, sw.to, sw.data, BigInt(sw.gas));
ok(good.status === "success", `post-approval swap from ${USER} with NAVigator's explicit ${GAS.swap} gas succeeds (used ${good.gasUsed})`);
const relayGas = (good.gasUsed * 111n) / 100n; // the relayer set 309,665 for 278,139 used on the approval: ~1.11x of simulated use
await test.revert({ id: snap }); const snap2 = await test.snapshot();
const bad = await send(USER, sw.to, sw.data, relayGas);
const why = await whyReverted(pub, bad.transactionHash, null);
ok(bad.status === "reverted" && why.reason === "IG", `same swap with a relayer-style limit (used x1.11 = ${relayGas}) reverts; decoded reason "${why.reason}" (${why.hint})`);
await test.revert({ id: snap2 }); const snap3 = await test.snapshot();
const est = BigInt(await pub.request({ method: "eth_estimateGas", params: [{ from: USER, to: sw.to, data: sw.data }] } as any));
const tight = await send(USER, sw.to, sw.data, est);
const why2 = tight.status === "reverted" ? await whyReverted(pub, tight.transactionHash, null) : null;
ok(tight.status === "reverted" && why2?.reason === "IG", `even the node's own eth_estimateGas (${est}) is too tight: reverts "${why2?.reason ?? "success"}" (hook needs gasleft > ${HOOK_MIN_GASLEFT})`);
await test.revert({ id: snap3 });
ok(decodeRevert("0x08c379a0000000000000000000000000000000000000000000000000000000000000002000000000000000000000000000000000000000000000000000000000000000024947000000000000000000000000000000000000000000000000000000000000") === "IG", "decodeRevert() turns raw revert data into \"IG\"");

// ---------- 3. pinned post-approval block (or latest): the fixed flow from the user's address ----------
const STEP3 = process.env.FORK_STEP3_BLOCK ?? "64650183";
await test.reset(STEP3 === "latest" ? { jsonRpcUrl: UPSTREAM } : { jsonRpcUrl: UPSTREAM, blockNumber: BigInt(STEP3) });
console.log(`fork reset to block ${await pub.getBlockNumber()} (${STEP3 === "latest" ? "latest" : "pinned: approval in place, wallet still 0 ETH"})`);
const gMain = await gasCheck(up, USER, false);
console.log(`mainnet pre-flight today for ${USER} (informational): ${gMain.ethWei} wei ETH, needs ${gMain.gasWeiNeeded} wei (${Number(gMain.gasWeiNeeded) / 1e18} ETH) -> enoughGas=${gMain.enoughGas}`);
const g0 = await gasCheck(pub, USER, false);
ok(g0.ethWei === 0n && !g0.enoughGas, `gas pre-flight flags the wallet as it is on mainnet: ${g0.ethWei} wei ETH < ${g0.gasWeiNeeded} needed -> UI blocks before any approval`);
await test.setBalance({ address: USER, value: g0.gasWeiNeeded }); // fork-only: as if the user added a few cents of ETH
const g1 = await gasCheck(pub, USER, false);
ok(g1.enoughGas, `with ${g1.ethWei} wei ETH the pre-flight passes (fork gas price; on mainnet the need is the figure printed above)`);
const alw = await usdc(cfg.swap.usdc, "allowance", [USER, cfg.swap.router]);
ok(alw >= amountIn, `the exact 10 USDC approval from the incident is still in place (${alw}) -> retry is a single swap tx`);
const n2 = await nvda(); const q2 = await quote(pub, cfg, n2, "buy", amountIn); const mo2 = minOut(BigInt(q2.amountOut), 50);
const txs = buildSwapTxs(cfg, n2, { owner: USER, side: "buy", amountInRaw: amountIn, amountOutMinRaw: mo2, deadline: Number((await pub.getBlock()).timestamp) + 300, needsApproval: alw < amountIn }, SUFFIX);
ok(txs.length === 1 && txs[0].kind === "swap" && Attribution.fromData(txs[0].data)?.codes?.[0] === CODE, `built 1 swap tx, suffix decodes to ${CODE}`);
const nBefore = (await pub.readContract({ address: n2.token, abi: ERC20_ABI, functionName: "balanceOf", args: [USER] })) as bigint;
const fin = await send(USER, txs[0].to, txs[0].data, BigInt(txs[0].gas));
const got = ((await pub.readContract({ address: n2.token, abi: ERC20_ABI, functionName: "balanceOf", args: [USER] })) as bigint) - nBefore;
ok(fin.status === "success" && got >= mo2, `fixed flow at step-3 block: swap 10 USDC -> ${got} raw NVDAc (quote ${q2.amountOut}, min ${mo2}), gas ${fin.gasUsed} of ${BigInt(txs[0].gas)}`);
const ethSpent = g0.gasWeiNeeded - (await pub.getBalance({ address: USER }));
ok(ethSpent > 0n && ethSpent <= g0.gasWeiNeeded, `gas paid from the added ETH: ${ethSpent} wei (within the pre-flight amount)`);
console.log(fails ? `${fails} FAILED` : "ALL PASS");
process.exit(fails ? 1 : 0);
