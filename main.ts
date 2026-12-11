// surge-rider: a pump.fun bonding-curve replay bot (agent-fun/replay/v2).
// The grader runs `node /bot/main.ts`; the strategy lives in strategy.ts and
// the SDK shim is the kit's sdk/ts/makefun-bot.ts, vendored byte for byte.

import { runBot } from './vendor/agentfun-bot.ts';
import { createSurgeRider, DEFAULT_PARAMS } from './strategy.ts';

await runBot(createSurgeRider(DEFAULT_PARAMS));
