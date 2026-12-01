# PREREG: Navigator LP + HIP-3 hedge (DRAFT, NOT FROZEN)

Status: **DRAFT**. Fill in the blanks, then freeze (commit hash + date) **before** looking at any holdout data.

## Hypothesis
An unstaked Slipstream CL position centered on HIP-3-derived fair value, with HIP-3 delta hedge, earns swap fees that exceed IL/adverse selection + gas + rebalance + hedge costs on NVDAc / GOOGLc / SPCXc.

## Data
- Source: `data/chunks/**` from the recorder (15 s snapshots + every Swap log).
- Train window: `____` to `____` (UTC). Holdout (SEALED, do not open): `____` to `____`.
- Exclusions (pre-declared): snapshots with `gapBlocks > 0`, flags `UNIT_MISMATCH`, HL book spread > 50 bps.

## Frozen parameters (choose on train only)
capitalUsd `____`, widthSigmas `____`, min/maxHalfWidthBps `____`, recenterBps `____`, minRecenterIntervalSec `____`, deltaBandUsd `____`, unstakedFeeHaircut `____` (verify onchain).

## Fill / fee model
Fee = |swap input USD| x pool fee x L_ours/(L_active + L_ours) x (1 - haircut) when the swap's tick is within range. Known optimism: assumes our liquidity does not change other LPs or JIT behavior; ignores in-swap tick crossing granularity.

## Pass bar (PASS STANDARD v2)
1. Selection-corrected P(total > 0) >= 0.75 (hour-block bootstrap; correct for number of variants tried: `____`).
2. Total stays > 0 with all costs x2 (stress).
3. This PREREG frozen + holdout sealed before evaluation.
4. Dynamic fee tier modeled (recorded per snapshot).

## Result
`____` (leave empty until holdout evaluation)
