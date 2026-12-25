import { localSigner, remoteSigner } from "@canon/api/witness";
import { createChain, keeperClient, useEnvironmentProxy } from "@canon/core";
import { privateKeyToAccount } from "viem/accounts";
import { Checker, type Log } from "./checker.js";
import { loadSettings } from "./config.js";
import { createCheckerServer } from "./server.js";

const settings = loadSettings(process.env);
if (process.env.OUTBOUND_USE_ENV_PROXY === "true") useEnvironmentProxy();
/** One JSON line each. An address can have a key or a password in it, so none is printed. */
const line = (level: string) => (about: object, message: string) => {
  const text = JSON.stringify({ level, time: new Date().toISOString(), ...about, message }, (_, value) => (value instanceof Error ? value.message : value));
  console.log(text.replace(/\b[a-z]+:\/\/[^\s"']+/gi, "[url]"));
};
const log: Log = { info: line("info"), warn: line("warn"), error: line("error") };
const checker = new Checker({
  witnessUrl: settings.witnessUrl, pin: settings.pin, responseSigner: settings.responseSigner, confirmations: settings.confirmations, production: settings.production, log,
  signer: settings.key ? localSigner(privateKeyToAccount(settings.key)) : remoteSigner(settings.signer!.url, settings.signer!.token), chains: settings.chains.map((chain) => createChain(chain)),
  keepers: settings.keeperUrls && [keeperClient(settings.keeperUrls[0]), keeperClient(settings.keeperUrls[1])],
});
const server = createCheckerServer(checker, settings.token).listen(settings.port, settings.host, () => log.info({ port: settings.port }, "the payment checker listens"));
checker.start();
for (const signal of ["SIGINT", "SIGTERM"] as const)
  process.once(signal, () => {
    server.close();
    server.closeAllConnections();
    void checker.close().then(() => process.exit(0));
  });
