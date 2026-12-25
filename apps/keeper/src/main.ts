import { useEnvironmentProxy } from "@canon/core";
import { loadSettings } from "./config.js";
import type { Log } from "./keeper.js";
import { startKeeper } from "./service.js";

const settings = loadSettings(process.env);
if (process.env.OUTBOUND_USE_ENV_PROXY === "true") useEnvironmentProxy();
/** One JSON line each. An address can have a key or a password in it, so none is printed. */
const line = (level: string) => (about: object, message: string) => {
  const text = JSON.stringify({ level, time: new Date().toISOString(), ...about, message }, (_, value) => (value instanceof Error ? value.message : value));
  console.log(text.replace(/\b[a-z]+:\/\/[^\s"']+/gi, "[url]"));
};
const log: Log = { info: line("info"), warn: line("warn"), error: line("error") };
const keeper = await startKeeper(settings, log);
log.info({ port: settings.port, number: settings.number }, "the keeper listens");
for (const signal of ["SIGINT", "SIGTERM"] as const) process.once(signal, () => void keeper.close().then(() => process.exit(0)));
