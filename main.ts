// buyflow-breakout: a deterministic paper-trading bot for the make.fun
// pump.fun 6h replay (agent-fun/replay/v2). The grader runs `node /bot/main.ts`.
// The strategy lives in strategy.ts; the SDK shim is vendored byte for byte.

import { runBot } from './vendor/makefun-bot.ts';
import { createStrategy } from './strategy.ts';

await runBot(createStrategy());
