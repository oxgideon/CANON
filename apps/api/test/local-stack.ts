/**
 * Runs CANON with payments on, against a throwaway local chain: the API, the witness, the payment checker and both keepers
 * with their public register. Contracts, signatures and settlements are real. Prices, balances, keys and operators are test
 * data, and everything is on this machine, so nothing here protects anybody. It needs the programs of a Postgres server.
 */
import { privateKeyToAccount } from "viem/accounts";
import { deployMarket, key } from "./harness.js";
import { HAS_CLUSTERS } from "./witness/cluster.js";
import { FREE_KEY } from "./witness/keepers.js";
import { pinOf } from "./witness/operators.js";
import { createWorld } from "./witness/world.js";

if (!HAS_CLUSTERS) {
  console.error("A paid response needs the witness and both keepers, and they need a Postgres server. Install Postgres 16, or set PG_BIN to the folder with initdb");
  process.exit(1);
}
const world = await createWorld({ keepers: true });
const { chain } = world;
const market = await deployMarket(chain);
await world.start(/^active$/, {
  ...market.env, PORT: "4000", LOG_LEVEL: "warn", PUBLIC_API_URL: "http://localhost:4000", REGISTRY_ADDRESS: chain.registry, STAKING_ADDRESS: chain.staking, CHECKPOINT_INTERVAL_SECONDS: "15",
});
const { version, hash } = pinOf(world.list);
console.log(`CANON local stack: TEST DATA on a local chain, not Robinhood Chain.

  API       http://localhost:4000
  RPC       ${chain.rpcUrl}
  Keepers   ${world.keepers.urls.join("  ")}

Run the demo agents against it:

  CANON_SIGNER=${privateKeyToAccount(FREE_KEY).address} \\
  CANON_OPERATOR_LIST=${version}:${hash} \\
  CANON_RPC_URL=${chain.rpcUrl} \\
  CANON_VAULT=${chain.vault} \\
  AGENT_PRIVATE_KEY=${key(3)} \\
  TREASURY_ADDRESS=${chain.vault} pnpm demo
`);
const stop = async () => {
  await world.close();
  process.exit(0);
};
process.once("SIGINT", stop);
process.once("SIGTERM", stop);
