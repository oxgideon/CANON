/** Read-only checks of every external assumption CANON makes, against the configured network. Sends no transactions. */
import {
  DEX_VENUES, assessFreshness, createChain, createParser, createQuoteReader, DEFAULT_HTTP, optionalRead, readDex, readWallet, rpc, normalize, normalizeInput, tokenInfo, useEnvironmentProxy,
} from "@canon/core";
import { domainSeparator, toFunctionSelector, zeroHash } from "viem";
import { loadConfig } from "../config.js";
import { registryAbi, usdgAbi } from "../contracts.js";

const { env, chain: settings } = loadConfig({ ...process.env, X402_ENFORCE: "false" });
if (env.OUTBOUND_USE_ENV_PROXY) useEnvironmentProxy();
const chain = createChain(settings);
const http = { ...DEFAULT_HTTP, useEnvProxy: env.OUTBOUND_USE_ENV_PROXY };
let failed = 0;
async function check(name: string, run: () => Promise<string>) {
  try {
    console.log(`ok    ${name}: ${await run()}`);
  } catch (error) {
    failed++;
    let cause = error as Error & { details?: string };
    while (cause.cause instanceof Error) cause = cause.cause;
    console.log(`FAIL  ${name}: ${(error as Error).message}${cause === error ? "" : ` (${cause.details ?? cause.name})`}`);
  }
  // The public RPC limits how fast one address may read.
  await new Promise((resolve) => setTimeout(resolve, 2500));
}
const ensure = (condition: unknown, message: string) => {
  if (!condition) throw new Error(message);
};

await check("RPC chain id", async () => {
  await chain.assertChain();
  return `${settings.chainId} at block ${await chain.client.getBlockNumber()}`;
});
await check("USDG metadata", async () => {
  const token = await tokenInfo(chain, settings.usdg);
  ensure(token?.symbol === "USDG" && token.decimals === 6, `unexpected token ${JSON.stringify(token)}`);
  return `${token?.name}, 6 decimals`;
});
await check("USDG EIP-3009", async () => {
  const read = chain.client.readContract;
  const actual = await rpc(read({ address: settings.usdg, abi: usdgAbi, functionName: "DOMAIN_SEPARATOR" }));
  const domain = { name: env.X402_ASSET_NAME, version: env.X402_ASSET_VERSION, chainId: settings.chainId, verifyingContract: settings.usdg };
  ensure(actual === domainSeparator({ domain }), "signing domain does not match");
  const state = await optionalRead(read({ address: settings.usdg, abi: usdgAbi, functionName: "authorizationState", args: [settings.usdg, zeroHash] }));
  ensure(state !== null, `authorizationState (${toFunctionSelector("authorizationState(address,bytes32)")}) is not supported`);
  return "domain and authorizationState confirmed";
});
await check("Stock Token addresses", async () => {
  const response = await fetch("https://api.robinhood.com/rhj/assets", { signal: AbortSignal.timeout(env.HTTP_TIMEOUT_MS) });
  ensure(response.ok, `Robinhood's asset list returned HTTP ${response.status}`);
  const { assets } = (await response.json()) as { assets: { tokenSymbol: string; deployments: { chainId: number; contractAddress: string }[] }[] };
  for (const [symbol, { token }] of Object.entries(settings.equities)) {
    const listed = assets.find((a) => a.tokenSymbol === symbol)?.deployments.find((d) => d.chainId === settings.chainId)?.contractAddress;
    ensure(listed?.toLowerCase() === token.toLowerCase(), `${symbol} is configured as ${token} but listed as ${listed ?? "nothing"}`);
  }
  return `${Object.keys(settings.equities).join(", ")} match Robinhood's asset list`;
});
for (const symbol of Object.keys(settings.equities))
  await check(`Chainlink ${symbol}`, async () => {
    const quotes = createQuoteReader(chain, { finnhubApiKey: null, twelveDataApiKey: null, http, maxAgeSeconds: env.QUOTE_MAX_AGE_SECONDS });
    const { data, sources } = await quotes.read({ symbol, source: "chainlink" });
    return `${(data.price as { decimal: string }).decimal} USD per token, ${assessFreshness(sources).isStale ? "stale" : "fresh"} (updated ${sources[0]?.observedAt})`;
  });
await check("Finalized blocks", async () => {
  const [latest, finalized] = await Promise.all([rpc(chain.client.getBlock()), rpc(chain.client.getBlock({ blockTag: "finalized" }))]);
  ensure(finalized.number <= latest.number, "the finalized block is ahead of the latest");
  return `${latest.number - finalized.number} blocks and ${latest.timestamp - finalized.timestamp} seconds behind the latest`;
});
for (const venue of DEX_VENUES)
  await check(`WETH/USDG on ${venue}`, async () => {
    const { data } = await readDex(chain, { token: settings.weth, venue });
    const pools = data.pools as { price: { decimal: string } | null }[];
    // These two are known to list this pair, so finding nothing would mean an address or interface is wrong.
    if (venue === "aero" || venue === "ramses") ensure(pools.length, "no pool found");
    const priced = pools.filter((p) => p.price);
    if (venue === "aero" || venue === "ramses") return `${pools.length} pools, ${priced.length} with a price: ${priced.map((p) => p.price?.decimal.slice(0, 9)).join(", ")}`;
    return pools.length ? `${pools.length} pools, first price ${pools[0]?.price?.decimal}` : "reachable, no pool";
  });
await check("DEX pair input", async () => {
  const [forward, reversed] = await Promise.all([
    readDex(chain, { token: settings.weth, pair: settings.usdg, venue: "uniswap-v3" }),
    readDex(chain, { token: settings.usdg, pair: settings.weth, venue: "uniswap-v3" }),
  ]);
  const prices = [forward, reversed].map(({ data }) => Number((data.reference as { price: { decimal: string } } | null)?.price.decimal));
  ensure(Math.abs((prices[0] as number) * (prices[1] as number) - 1) < 0.02, `reversed prices do not agree: ${prices.join(" and ")}`);
  const { data } = await readDex(chain, { token: settings.weth, venue: "all" });
  const pools = (data.pools as { venue: string; pool: string; type: string }[]).filter((p) => p.pool.length === 42 && p.type !== "liquidity_book");
  const refused = await Promise.all(pools.map(({ pool }) =>
    readDex(chain, { token: settings.weth, pair: pool as `0x${string}`, venue: "all" }).then(() => false, (error: Error) => /pair is a pool/.test(error.message))));
  ensure(pools.length && refused.every(Boolean), "a pool address was accepted as a token");
  return `both directions agree, and all ${pools.length} pool addresses tried were refused`;
});
await check("Wallet read", async () => {
  const { data } = await readWallet(chain, { address: settings.usdg, tokens: [] });
  return `${data.accountType} at block ${data.blockNumber}`;
});
if (env.REGISTRY_ADDRESS)
  await check("Registry", async () => `${await rpc(chain.client.readContract({ address: env.REGISTRY_ADDRESS as `0x${string}`, abi: registryAbi, functionName: "checkpointCount" }))} checkpoints`);
if (env.SEC_USER_AGENT)
  await check("SEC EDGAR", async () => {
    const { parse } = createParser();
    const { data } = await normalize(normalizeInput.parse({ format: "sec-edgar", ticker: "AAPL", form: "10-K", limit: 1 }), { http, secUserAgent: env.SEC_USER_AGENT ?? null, parse });
    return `${(data.company as { name: string }).name}, latest 10-K ${(data.filings as { filingDate: string }[])[0]?.filingDate}`;
  });
else console.log("skip  SEC EDGAR: SEC_USER_AGENT is not set");
console.log(failed ? `\n${failed} check(s) failed` : "\nAll checks passed");
process.exit(failed ? 1 : 0);
