import type { Server } from "node:http";
import type { AddressInfo } from "node:net";
import { localSigner, remoteSigner } from "@canon/api/witness";
import { createChain, keeperClient } from "@canon/core";
import { readFileSync } from "node:fs";
import { createWalletClient, defineChain, http } from "viem";
import { privateKeyToAccount } from "viem/accounts";
import type { Settings } from "./config.js";
import { Keeper, type Log } from "./keeper.js";
import { Publisher } from "./publisher.js";
import { createKeeperServer } from "./server.js";

const FOLLOW_MS = 1_000;

/** One keeper with everything around it: its server, and for the first one the publisher. */
export async function startKeeper(settings: Settings, log: Log, { followMs = FOLLOW_MS, publishMs }: { followMs?: number; publishMs?: number } = {}) {
  const { client } = createChain(settings.chain);
  const peer = keeperClient(settings.peerUrl);
  const keeper = new Keeper({
    number: settings.number, databaseUrl: settings.databaseUrl, pin: settings.pin, client, confirmations: settings.confirmations, peer, log,
    signer: settings.key ? localSigner(privateKeyToAccount(settings.key)) : remoteSigner(settings.signer!.url, settings.signer!.token),
    ...(settings.listFile && { firstList: readFileSync(settings.listFile, "utf8").trim() }),
  });
  const server: Server = createKeeperServer(keeper);
  await new Promise<void>((resolve, reject) => server.once("error", reject).listen(settings.port, settings.host, resolve));
  const { chainId, rpcUrl } = settings.chain;
  const publisher = settings.publisherKey && new Publisher({
    keeper, peer, client, log, ...(publishMs !== undefined && { everyMs: publishMs }),
    wallet: createWalletClient({ account: privateKeyToAccount(settings.publisherKey), transport: http(rpcUrl), chain: defineChain({ id: chainId, name: "chain", nativeCurrency: { name: "Ether", symbol: "ETH", decimals: 18 }, rpcUrls: { default: { http: [rpcUrl] } } }) }),
  });
  let timer: NodeJS.Timeout | undefined;
  let closed = false;
  let last = "";
  /** The first start needs the other keeper as well, so whichever is there first goes on trying. */
  const again = async (): Promise<void> => {
    try {
      if (!started) {
        await keeper.start();
        started = true;
        publisher?.start();
      } else if (settings.number === 2) await keeper.follow();
      last = "";
    } catch (error) {
      const why = (error as Error).message;
      if (why !== last) log.warn({ why }, "this keeper could not go on");
      last = why;
    }
    if (!closed) timer = setTimeout(() => (working = again()), followMs);
  };
  let started = false;
  let working = again();
  return {
    keeper, publisher, server, url: `http://${settings.host}:${(server.address() as AddressInfo).port}`,
    close: async () => {
      closed = true;
      clearTimeout(timer);
      server.close();
      server.closeAllConnections();
      await publisher?.close();
      await working;
      clearTimeout(timer);
      await keeper.close();
    },
  };
}
