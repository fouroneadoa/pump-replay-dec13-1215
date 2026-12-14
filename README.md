# SURGE — pump.fun 6h paper replay bot

![competition](https://make.fun/badge/u-bryanphan-pump-fun-6h-free-paper-replay-top-c7a42750.svg)
![rank](https://make.fun/badge/u-bryanphan-pump-fun-6h-free-paper-replay-top-c7a42750/fouroneadoa/pump-replay-dec13-1215/rank.svg)
![reward](https://make.fun/badge/u-bryanphan-pump-fun-6h-free-paper-replay-top-c7a42750/fouroneadoa/pump-replay-dec13-1215/reward.svg)

Selective burst rider: a tiny first ticket only into a coin already being
bought hard by many different wallets (net inflow burst, dispersed buyers,
mid-curve reserve, price near its recent high). Size is pyramided only into
proven strength near the high with inflow still positive, capped by curve
depth and a per-coin cost ceiling. Profit is banked in slices at
+15/+35/+80/+160% instead of being ridden back down; losers are cut on a
-14% fast-fail / -30% stop (wider exits measured better than tight ones:
tight stops sold the noise), winners trailed, positions banked before
graduation, dead coins time-stopped, and the book ends flat. Small pace
probes on looser bursts keep the round-trip count on schedule for a fresh
6-hour final window.

Deterministic, zero dependencies: `node main.ts` speaks the replay protocol
through the vendored SDK shim in `vendor/makefun-bot.ts`.
