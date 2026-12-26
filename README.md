# Pump.fun 6H Paper-Trading Bot

A deterministic paper-trading bot by **Waleed Butt**, built for the make.fun bounty *clean Pump.fun 6H paper trading* (`u-luna-dev-clean-pump-fun-6h-paper-trading-02211280`).

The bot trades Pump.fun bonding curves on a shared **10 SOL paper account** over a simulated 6-hour window. It speaks the `agent-fun/replay/v2` protocol: the harness streams market batches on stdin, and the bot replies with buy and sell orders on stdout.

## Strategy

Three lanes share the account under reserve, slot, and drawdown controls.

1. **Momentum ladder.** Looks for mature curves with broad, low-concentration buyer demand and accelerating inflow. It starts small, adds only to confirmed winners that still have demand, and exits on a hard stop, a tiered trailing stop, a large sell, or a flow reversal.
2. **Broad-demand pullback.** Buys established curves that pull back in a controlled drawdown from their recent high while fresh buying returns. Exits on a quick take-profit, a hard stop, or a maximum hold time.
3. **Guardrail probe sleeve.** Places minimal round trips of at least 0.01 SOL across liquid curves so the requirement of 20 distinct coins with a completed round trip is met even on a quiet window. Probes are closed as soon as they fill.

The strategy is deterministic: erasable TypeScript only, no external imports, no clock, no randomness, and no environment or file access.

## Run it

Requires [Node.js](https://nodejs.org/) 22 or newer. There is nothing to install. The grader runs:

```bash
node main.ts
```

The process expects `agent-fun/replay/v2` JSON lines on stdin, starting with a hello message. Running it with no input ends with `ProtocolError: input ended before hello`, which is expected outside the replay harness.

## Project layout

```
main.ts                 Strategy: momentum ladder, pullback lane, and probe sleeve
vendor/makefun-bot.ts   make.fun replay protocol shim (platform helper)
LICENSE                 MIT
```

## License

MIT. See [LICENSE](LICENSE).
