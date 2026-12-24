import { spawn } from "node:child_process";
import { fileURLToPath } from "node:url";
import { sleep } from "./client.js";

/** Starts an API in its own process, with a limited heap, for attacks that can kill it. */
export async function boot(env: Record<string, string>, heapMb: number) {
  const child = spawn(process.execPath, [`--max-old-space-size=${heapMb}`, "--import", "tsx", fileURLToPath(new URL("./server.ts", import.meta.url)), JSON.stringify(env)], { stdio: ["ignore", "pipe", "ignore"] });
  const url = await new Promise<string>((resolve, reject) => {
    let output = "";
    child.once("exit", (code) => reject(new Error(`the API did not start (${code})`)));
    child.stdout.on("data", (data) => {
      const ready = /READY (http\S+)/.exec((output += data));
      if (ready?.[1]) resolve(ready[1]);
    });
  });
  const alive = async () => {
    await sleep(500);
    return child.exitCode === null && child.signalCode === null ? "alive" : `dead (${child.signalCode ?? child.exitCode})`;
  };
  return { url, alive, kill: () => void child.kill("SIGKILL") };
}
