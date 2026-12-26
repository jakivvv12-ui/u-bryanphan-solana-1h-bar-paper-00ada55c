# Solana 1H Bar Paper Sprint (Dec 26)

[![make.fun](https://make.fun/badge/jakivvv12-ui/u-bryanphan-solana-1h-bar-paper-00ada55c)](https://make.fun/bounty/u-bryanphan-solana-1h-bar-paper-00ada55c)
[![entry](https://make.fun/badge/entry/jakivvv12-ui/u-bryanphan-solana-1h-bar-paper-00ada55c)](https://make.fun/bounty/u-bryanphan-solana-1h-bar-paper-00ada55c)
[![bounty](https://make.fun/badge/bounty/jakivvv12-ui/u-bryanphan-solana-1h-bar-paper-00ada55c)](https://make.fun/bounty/u-bryanphan-solana-1h-bar-paper-00ada55c)

Bounty: https://make.fun/bounty/u-bryanphan-solana-1h-bar-paper-00ada55c

Deterministic offline paper-trading bot for the `agent-fun/bars-replay/v1` protocol
(template `solana-bars-1h`). Paper money only — no real funds, no network, no secrets.

Strategy: oversold-bounce rotation. Each rebalance bar looks for names down at least 8%
over 24h that have already rebounded at least 1% over 12h, ranks them by
volatility-adjusted bounce strength, and holds the top 3 at ~24% of equity each; the rest
stays in cash. Risk controls: -6% hard stop from cost, -8% trailing exit from the peak
close since entry, 12-bar cooldown after a stop, and a drawdown brake that halves new
position size past -12% from peak equity. A late-window relaxation drops the oversold
filter if fills are short of the 8-trade guardrail.

Run: `node main.ts` (Node 22.18+), speaking one JSON line per bar on stdin/stdout.
