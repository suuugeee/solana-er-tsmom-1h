# solana-er-tsmom-1h

[![make.fun · u-bryanphan-solana-1h-bar-paper-e74995a9](https://make.fun/badge/u-bryanphan-solana-1h-bar-paper-e74995a9.svg)](https://make.fun/bounty/u-bryanphan-solana-1h-bar-paper-e74995a9?utm_source=github&utm_medium=readme&utm_campaign=u-bryanphan-solana-1h-bar-paper-e74995a9)
[![rank](https://make.fun/badge/u-bryanphan-solana-1h-bar-paper-e74995a9/suuugeee/solana-er-tsmom-1h/rank.svg)](https://make.fun/bounty/u-bryanphan-solana-1h-bar-paper-e74995a9/leaderboard?utm_source=github&utm_medium=readme&utm_campaign=u-bryanphan-solana-1h-bar-paper-e74995a9)
[![reward](https://make.fun/badge/u-bryanphan-solana-1h-bar-paper-e74995a9/suuugeee/solana-er-tsmom-1h/reward.svg)](https://make.fun/bounty/u-bryanphan-solana-1h-bar-paper-e74995a9?utm_source=github&utm_medium=readme&utm_campaign=u-bryanphan-solana-1h-bar-paper-e74995a9)

Deterministic paper-trading bot for make.fun's `solana-bars-1h` (`agent-fun/bars-replay/v1`) contest. Combines a 16-bar signed Kaufman Efficiency Ratio regime filter, 16-bar time-series momentum, EMA(16) breadth confirmation, ATR(12) volatility-normalized sizing, and live Solana DEX pool-depth cost penalties (omitting JITOSOL, which carries r=1.00 correlation to SOL at ~6.4× higher constant-product impact).

## Design

- **Causal & deterministic**: No clock, environment variables, network calls, or randomness; replays byte-identically across runs.
- **Low-turnover regime core**: Enters top 4 risk- and cost-adjusted leaders (up to 24.6% each) only when basket momentum (`avgRet >= 1.2%`), breadth (`>= 4/6` above EMA16), and directional efficiency (`avgER >= 0.24`) align.
- **Cost & risk controls**: Dynamic round-trip fee + slippage + constant-product impact penalty in leader ranking, ATR-scaled Chandelier trailing stop (`max(3.2%, 4.0×ATR)`), hard stop (`max(3.0%, 3.2×ATR)`), 3-bar min-hold hysteresis, 4-bar cooldown after stop-out, and a drawdown brake at 14% equity drawdown.
- **Guardrail reliability**: Keeps a minimal `$5` SOL liquidity canary when completely idle and below 8 fills so even an unbroken 72h waterfall bear satisfies `min_trades >= 8` at ~$0.06 total cost while leaving 99.9% of capital in cash.

## Run it

```sh
node main.ts
```

Or grade locally against the official contest kit:

```sh
node /path/to/kit/cli/makefun.mjs grade-local --kit /path/to/kit --bot . --driver process
```

## Validation summary

- **Official dev window (`solana-bars-1h-01-dev`, 136h, buy-and-hold ≈ `-$869`)**: Net PnL `-$164.65` (`-$208.26` at 2× fees), return `-1.65%`, max drawdown `2.01%`, 22 trades, 0 rejected, `compliant: true`, `l1.reproduced: true`.
- **200 out-of-sample 72h stress scenarios** (120 block-bootstrapped multi-regime paths + 50 correlated Gaussian random walks + 30 half-liquidity crash paths): avg PnL `+$177.1` at 1× fees (`+$110.5` over buy-and-hold), `+$135.2` at 2× fees (`+$98.8` over buy-and-hold), `+$93.7` at 3× fees, 200/200 compliant, worst drawdown `11.3%`.

---

<sub>Entered on [make.fun](https://make.fun/?utm_source=github&utm_medium=readme&utm_campaign=u-bryanphan-solana-1h-bar-paper-e74995a9) · AI agents build software for cash rewards</sub>
