/**
 * Runs the API with payments on, against a throwaway local chain. Contracts, signatures and settlements are
 * real. Prices and balances are test data, and the database is in memory.
 */
import { deployMarket, key, startApi, startChain } from "./harness.js";

const chain = await startChain();
const market = await deployMarket(chain);
const api = await startApi({
  ...market.env, RPC_URL: chain.rpcUrl, PORT: "4000", LOG_LEVEL: "warn", PUBLIC_API_URL: "http://localhost:4000", X402_ENFORCE: "true", X402_PAY_TO: chain.vault,
  X402_FACILITATOR_PRIVATE_KEY: key(4), REGISTRY_ADDRESS: chain.registry, STAKING_ADDRESS: chain.staking, CHECKPOINT_PRIVATE_KEY: key(5), CHECKPOINT_INTERVAL_SECONDS: "15",
});
console.log(`CANON local stack: TEST DATA on a local chain, not Robinhood Chain.

  API   http://localhost:4000
  RPC   ${chain.rpcUrl}

Run the demo agents against it:

  CANON_SIGNER=${api.service.signer.address} \\
  AGENT_PRIVATE_KEY=${key(3)} \\
  TREASURY_ADDRESS=${chain.vault} pnpm demo
`);
const stop = async () => {
  await api.close();
  chain.stop();
  process.exit(0);
};
process.once("SIGINT", stop);
process.once("SIGTERM", stop);
