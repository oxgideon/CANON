import { spawn } from "node:child_process";
import { fileURLToPath } from "node:url";

/** Runs one of the operator commands as an operator would. */
export async function spawnCli(name: string, args: string[], env: Record<string, string>, cwd?: string): Promise<{ code: number | null; output: string }> {
  const { PATH = "", HOME = "" } = process.env;
  const child = spawn(process.execPath, ["--import", import.meta.resolve("tsx"), fileURLToPath(new URL(`../../src/cli/${name}.ts`, import.meta.url)), ...args], { cwd, env: { PATH, HOME, ...env }, stdio: ["ignore", "pipe", "pipe"] });
  let output = "";
  for (const stream of [child.stdout, child.stderr]) stream.on("data", (data) => (output += data));
  const code = await new Promise<number | null>((resolve) => child.once("close", resolve));
  return { code, output };
}
