import { type Address, type PublicClient, createPublicClient, defineChain, http } from "viem";
import type { Source } from "../envelope.js";
import { CanonError } from "../errors.js";

export const ROBINHOOD_CHAIN_ID = 4663;

/**
 * Uniswap addresses are from Uniswap's own deployment record:
 * https://github.com/Uniswap/contracts/blob/main/deployments/4663.md
 * Aero addresses are from https://app.aero.xyz/docs/security/ and Ramses addresses from
 * https://www.ramses.xyz/docs/contract-addresses (Robinhood tab).
 */
export const ROBINHOOD_DEFAULTS = {
  rpcUrl: "https://rpc.mainnet.chain.robinhood.com",
  explorerUrl: "https://robinhoodchain.blockscout.com",
  usdg: "0x5fc5360D0400a0Fd4f2af552ADD042D716F1d168",
  weth: "0x0Bd7D308f8E1639FAb988df18A8011f41EAcAD73",
  uniswapV2Factory: "0x8bcEaA40B9AcdfAedF85AdF4FF01F5Ad6517937f",
  uniswapV3Factory: "0x1f7d7550B1b028f7571E69A784071F0205FD2EfA",
  uniswapV4StateView: "0xF3334192D15450CdD385c8B70e03f9A6bD9E673b",
  aero: {
    slipstreamFactory: "0xc63d7338c178e805c544B8f897066bD3BBcBE136",
    volatileFactory: "0x8E6a9FCd1d638CC760Ffba397605Fe3355dE76D2",
  },
  ramses: {
    v3Factory: "0xE0c4ceb92d08CA985bB70fe0a22fEb121A9854A8",
    pairFactory: "0x43B2Bf9f33036a02fC7A00935571c2A6b0108e66",
    dlmmFactory: "0xdcD5F77697914E27f56FD263EF82923C8524AbAc",
  },
} as const;

export interface EquityListing {
  token: Address;
  feed: Address;
}

/**
 * Stock Tokens and Chainlink USD feeds. The tokens match Robinhood's own list, https://api.robinhood.com/rhj/assets
 * (`pnpm check:live` compares them again). The feeds come from third-party references that agree with each other,
 * so each read also checks the feed's description() and the token's symbol().
 */
export const DEFAULT_EQUITIES: Record<string, EquityListing> = {
  AAPL: { token: "0xaF3D76f1834A1d425780943C99Ea8A608f8a93f9", feed: "0x6B22A786bAa607d76728168703a39Ea9C99f2cD0" },
  NVDA: { token: "0xd0601CE157Db5bdC3162BbaC2a2C8aF5320D9EEC", feed: "0x379EC4f7C378F34a1B47E4F3cbeBCbAC3E8E9F15" },
  TSLA: { token: "0x322F0929c4625eD5bAd873c95208D54E1c003b2d", feed: "0x4A1166a659A55625345e9515b32adECea5547C38" },
};

export interface ChainConfig {
  chainId: number;
  rpcUrl: string;
  explorerUrl: string;
  usdg: Address;
  weth: Address;
  /** A null address turns that venue off. */
  uniswapV2Factory: Address | null;
  uniswapV3Factory: Address | null;
  uniswapV4StateView: Address | null;
  aero: { slipstreamFactory: Address | null; volatileFactory: Address | null };
  ramses: { v3Factory: Address | null; pairFactory: Address | null; dlmmFactory: Address | null };
  equities: Record<string, EquityListing>;
  timeoutMs: number;
}

export interface ChainContext {
  config: ChainConfig;
  client: PublicClient;
  /** Fails unless the RPC really serves the configured chain. Cached after the first success. */
  assertChain(): Promise<void>;
}

export function createChain(config: ChainConfig): ChainContext {
  const client = createPublicClient({
    chain: defineChain({
      id: config.chainId,
      name: "Robinhood Chain",
      nativeCurrency: { name: "Ether", symbol: "ETH", decimals: 18 },
      rpcUrls: { default: { http: [config.rpcUrl] } },
      blockExplorers: { default: { name: "Blockscout", url: config.explorerUrl } },
    }),
    transport: http(config.rpcUrl, { batch: { batchSize: 50 }, timeout: config.timeoutMs, retryCount: 2 }),
  });
  let verified: Promise<void> | null = null;
  return {
    config,
    client,
    assertChain() {
      verified ??= rpc(client.getChainId()).then((id) => {
        if (id !== config.chainId)
          throw new CanonError("UPSTREAM_INVALID", `RPC serves chain ${id}, but chain ${config.chainId} is configured`);
      });
      verified.catch(() => (verified = null));
      return verified;
    },
  };
}

/** Reports a failed RPC call without exposing the endpoint, whose URL may contain a key. */
export async function rpc<T>(call: Promise<T>): Promise<T> {
  try {
    return await call;
  } catch (error) {
    if (error instanceof CanonError) throw error;
    throw new CanonError("UPSTREAM_UNAVAILABLE", "Robinhood Chain RPC request failed", { cause: error });
  }
}

const REVERTS = new Set(["ContractFunctionRevertedError", "ContractFunctionZeroDataError", "AbiDecodingZeroDataError"]);

/**
 * For a read a contract may legitimately not support: null if the contract rejects it. An RPC outage
 * still throws, so "could not ask" is never reported as "does not exist".
 */
export async function optionalRead<T>(call: Promise<T>): Promise<T | null> {
  try {
    return await call;
  } catch (error) {
    for (let e: unknown = error; e instanceof Error; e = e.cause) if (REVERTS.has(e.name)) return null;
    return rpc(Promise.reject(error));
  }
}

export interface Snapshot {
  blockNumber: bigint;
  observedAt: Date;
  started: number;
}

/** Pins a block, so every value in one response describes the same state. */
export async function takeSnapshot(chain: ChainContext): Promise<Snapshot> {
  const started = Date.now();
  await chain.assertChain();
  const block = await rpc(chain.client.getBlock());
  return { blockNumber: block.number, observedAt: new Date(Number(block.timestamp) * 1000), started };
}

/** A healthy chain head is seconds old, so an older one means that the RPC has fallen behind. */
const MAX_BLOCK_AGE_SECONDS = 120;

export function chainSource(snapshot: Snapshot, locator: string | null, name = "Robinhood Chain"): Source {
  return {
    name,
    type: "onchain",
    role: "data",
    locator,
    fetchedAt: new Date().toISOString(),
    observedAt: snapshot.observedAt.toISOString(),
    maxAgeSeconds: MAX_BLOCK_AGE_SECONDS,
    latencyMs: Date.now() - snapshot.started,
    blockNumber: snapshot.blockNumber.toString(),
    contentHash: null,
  };
}
