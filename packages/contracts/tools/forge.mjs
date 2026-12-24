// Runs the pinned forge binary with the pinned compiler. All arguments are forwarded.
import { spawnSync } from "node:child_process";
import { fileURLToPath } from "node:url";
const root = fileURLToPath(new URL("..", import.meta.url));
const result = spawnSync(`${root}node_modules/.bin/forge`, process.argv.slice(2), {
  cwd: root,
  stdio: "inherit",
  env: { ...process.env, FOUNDRY_SOLC: process.env.FOUNDRY_SOLC ?? `${root}tools/solc.mjs` },
});
if (result.error) console.error(result.error);
process.exit(result.status ?? 1);
