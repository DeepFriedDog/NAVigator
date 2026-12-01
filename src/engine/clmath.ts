/**
 * Concentrated-liquidity math (Uniswap v3 / Aerodrome Slipstream), float precision (fine for analytics, NOT for tx building).
 * Raw price p = 1.0001^tick = raw token1 per raw token0.
 * "Human" stock price P = USDC per 1 stock token, handled via PoolMeta.
 */
export interface PoolMeta { token0: string; token1: string; dec0: number; dec1: number; stockIsToken1: boolean; feePips: number; tickSpacing: number; factory?: string; unstakedFeePips?: number }

export const Q96 = 2 ** 96;
export const tickToRawPrice = (tick: number) => Math.pow(1.0001, tick);
export const rawPriceToTick = (p: number) => Math.log(p) / Math.log(1.0001);
export const sqrtX96ToRawPrice = (s: bigint | number) => { const x = Number(s) / Q96; return x * x; };

/** raw price (token1/token0) -> USDC per stock token */
export function rawToHuman(p: number, m: PoolMeta): number {
  const human1per0 = p * 10 ** (m.dec0 - m.dec1); // token1 units per 1 token0 unit
  return m.stockIsToken1 ? 1 / human1per0 : human1per0;
}
export function humanToRaw(P: number, m: PoolMeta): number {
  const human1per0 = m.stockIsToken1 ? 1 / P : P;
  return human1per0 / 10 ** (m.dec0 - m.dec1);
}
export const humanToTick = (P: number, m: PoolMeta) => rawPriceToTick(humanToRaw(P, m));
export const tickToHuman = (t: number, m: PoolMeta) => rawToHuman(tickToRawPrice(t), m);
/** Pool liquidity in "human" units (sqrt(stock * USDC)) */
export const liqRawToHuman = (L: number, m: PoolMeta) => L / 10 ** ((m.dec0 + m.dec1) / 2);

export function snapTick(t: number, spacing: number, mode: "floor" | "ceil" | "round" = "round") {
  const f = mode === "floor" ? Math.floor : mode === "ceil" ? Math.ceil : Math.round;
  return f(t / spacing) * spacing;
}

/* -------- human-unit position math: X = stock, Y = USDC, P = Y per X, range [Pa, Pb] -------- */
export function amountsForLiquidity(L: number, P: number, Pa: number, Pb: number) {
  const s = Math.sqrt(Math.min(Math.max(P, Pa), Pb)), sa = Math.sqrt(Pa), sb = Math.sqrt(Pb);
  return { stock: L * (1 / s - 1 / sb), usdc: L * (s - sa) };
}
export function liquidityForCapital(capitalUsd: number, P: number, Pa: number, Pb: number) {
  const unit = amountsForLiquidity(1, P, Pa, Pb);
  const v = unit.stock * P + unit.usdc;
  return v > 0 ? capitalUsd / v : 0;
}
export function positionValue(L: number, P: number, Pa: number, Pb: number) {
  const a = amountsForLiquidity(L, P, Pa, Pb);
  return { ...a, valueUsd: a.stock * P + a.usdc };
}

/* -------- executable price: walk initialized ticks (raw units) -------- */
export interface TickLiq { tick: number; liquidityNet: number }

/**
 * Simulate an exact-input swap of `usdIn` through the pool. side "buy" = USDC in, stock out.
 * Returns average USDC per stock (incl. pool fee) and price impact vs mid.
 */
export function simulateSwap(m: PoolMeta, sqrtPriceX96: bigint, liquidity: bigint, ticks: TickLiq[], side: "buy" | "sell", usdIn: number) {
  const midHuman = rawToHuman(sqrtX96ToRawPrice(sqrtPriceX96), m);
  const fee = m.feePips / 1e6;
  // which token goes in?
  const usdcIsToken0 = m.stockIsToken1;
  const inIsToken0 = side === "buy" ? usdcIsToken0 : !usdcIsToken0;
  const zeroForOne = inIsToken0; // token0 in -> raw price falls
  const inDec = inIsToken0 ? m.dec0 : m.dec1;
  const outDec = inIsToken0 ? m.dec1 : m.dec0;
  const inHuman = side === "buy" ? usdIn : usdIn / midHuman; // stock amount for sells
  let rem = inHuman * 10 ** inDec * (1 - fee);
  let out = 0;
  let s = Number(sqrtPriceX96) / Q96;
  let L = Number(liquidity);
  const curTick = Math.floor(rawPriceToTick(s * s));
  const sorted = zeroForOne
    ? ticks.filter((t) => t.tick <= curTick).sort((a, b) => b.tick - a.tick)
    : ticks.filter((t) => t.tick > curTick).sort((a, b) => a.tick - b.tick);
  let i = 0, crossed = 0, exhausted = false;
  while (rem > 1e-9) {
    if (L <= 0) { exhausted = true; break; }
    const next = sorted[i];
    const sNext = next ? Math.sqrt(tickToRawPrice(next.tick)) : zeroForOne ? s * 0.5 : s * 2; // beyond known ticks: assume liquidity continues (flagged)
    if (zeroForOne) {
      const need = (L * (s - sNext)) / (s * sNext);
      if (rem < need) { const sNew = (L * s) / (L + rem * s); out += L * (s - sNew); s = sNew; rem = 0; break; }
      rem -= need; out += L * (s - sNext); s = sNext;
      if (!next) { exhausted = true; break; }
      L -= next.liquidityNet;
    } else {
      const need = L * (sNext - s);
      if (rem < need) { const sNew = s + rem / L; out += (L * (sNew - s)) / (s * sNew); s = sNew; rem = 0; break; }
      rem -= need; out += (L * (sNext - s)) / (s * sNext); s = sNext;
      if (!next) { exhausted = true; break; }
      L += next.liquidityNet;
    }
    i++; crossed++;
  }
  const outHuman = out / 10 ** outDec;
  const avgPx = side === "buy" ? (outHuman > 0 ? usdIn / outHuman : NaN) : (outHuman / inHuman);
  const impactBps = side === "buy" ? ((avgPx - midHuman) / midHuman) * 1e4 : ((midHuman - avgPx) / midHuman) * 1e4;
  return { side, usdIn, avgPx, impactBps, ticksCrossed: crossed, exhausted, endPx: rawToHuman(s * s, m) };
}
