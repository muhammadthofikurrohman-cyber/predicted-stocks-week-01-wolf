// Sandbox entrypoint for predicted-stocks-week-01 (Node 22, stdlib only).
// The make.fun sandbox runs offline with env_secrets: false; this program
// only copies PREDICTED.json from the repository root (/bot) to
// /output/PREDICTED.json with mode 0644. The live trading bot is
// node/bot.mjs and runs on the entrant's own machine.

import { chmodSync, copyFileSync, mkdirSync } from 'node:fs';
import { join } from 'node:path';

const botDir = process.env.MAKEFUN_BOT_DIR ?? '/bot';
const outputDir = process.env.MAKEFUN_OUTPUT_DIR ?? '/output';

mkdirSync(outputDir, { recursive: true });
const destination = join(outputDir, 'PREDICTED.json');
try {
  copyFileSync(join(botDir, 'PREDICTED.json'), destination);
  chmodSync(destination, 0o644);
} catch (err) {
  console.error(`PREDICTED.json could not be copied from ${botDir}: ${(err as Error).message}`);
  process.exit(1);
}
