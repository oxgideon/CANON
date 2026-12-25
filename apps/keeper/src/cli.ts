/**
 * For whoever runs one keeper. See Keepers in docs/DEPLOYMENT.md.
 *
 *   keeper install          make the journal in an empty database, with the owner's login in KEEPER_ADMIN_URL
 *   keeper archive <file>   hand the first keeper the archive that two operators approved, with the settings of the service
 */
import { readFileSync } from "node:fs";
import { createChain, keeperClient } from "@canon/core";
import { loadSettings } from "./config.js";
import { Keeper } from "./keeper.js";
import { install } from "./schema.js";

const [command, file] = process.argv.slice(2).filter((arg) => arg !== "--");
try {
  if (command === "install") {
    const { KEEPER_ADMIN_URL } = process.env;
    if (!KEEPER_ADMIN_URL) throw new Error("Set KEEPER_ADMIN_URL to the login of the database's owner");
    await install(KEEPER_ADMIN_URL);
    console.log("The journal is ready. Now make a login for the service, IN ROLE canon_keeper_service");
  } else if (command === "archive" && file) {
    const settings = loadSettings(process.env);
    const say = () => {};
    const keeper = new Keeper({ number: settings.number, databaseUrl: settings.databaseUrl, pin: settings.pin, client: createChain(settings.chain).client, confirmations: settings.confirmations, peer: keeperClient(settings.peerUrl), log: { info: say, warn: say, error: say }, signer: { address: null, sign: async () => "" } });
    try {
      const answer = await keeper.addArchive(readFileSync(file, "utf8").trim());
      if (!answer.ok) throw new Error(`Refused: ${answer.why}`);
      console.log("The archive is on record. The service goes on with it by itself");
    } finally {
      await keeper.close();
    }
  } else throw new Error("Usage: keeper install | archive <file>");
} catch (error) {
  console.error((error as Error).message);
  process.exitCode = 1;
}
