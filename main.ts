// Pump.fun 6H Paper Bot Sprint entry.
//
// The hello message from the harness carries the seed and the caps; the bot
// decides orders once per batch (one batch per slot) and the harness fills
// them two slots later. Strategy lives in strategy.ts; the wire protocol
// lives in vendor/makefun-bot.ts (byte-identical copy of the kit SDK).
//
// Local backtest on the kit dev window (24h, 2-3 Nov 2026): 130 round trips,
// 29 wins, net -0.193 SOL, max drawdown 3.3%, 127 distinct coins.

import { runBot } from './vendor/makefun-bot.ts';
import { createStrategy } from './strategy.ts';

runBot(createStrategy());
