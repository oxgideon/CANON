import { type Address, encodeAbiParameters, erc20Abi, getAddress, isAddressEqual, keccak256, parseAbi, zeroAddress } from "viem";
import { z } from "zod";
import { type Amount, amountFromUnits, ratio } from "../decimal.js";
import { assessFreshness } from "../envelope.js";
import { CanonError } from "../errors.js";
import type { HandlerResult } from "../normalize/index.js";
import { type ChainContext, chainSource, rpc, takeSnapshot } from "./config.js";
import { type TokenInfo, requireToken } from "./tokens.js";
import { addressInput } from "./wallet.js";

export const DEX_VENUES = ["uniswap-v2", "uniswap-v3", "uniswap-v4"] as const;

export const dexInput = z.strictObject({
  token: addressInput.describe("Token to price"),
  quote: addressInput.optional().describe("Token to price it in (default USDG)"),
  venue: z.enum(["all", ...DEX_VENUES]).default("all"),
});
export type DexInput = z.infer<typeof dexInput>;

const abi = parseAbi([
  "function getPair(address,address) view returns (address)",
  "function getReserves() view returns (uint112 reserve0, uint112 reserve1, uint32 blockTimestampLast)",
  "function getPool(address,address,uint24) view returns (address)",
  "function slot0() view returns (uint160 sqrtPriceX96, int24 tick, uint16, uint16, uint16, uint8, bool)",
  "function liquidity() view returns (uint128)",
  "function getSlot0(bytes32 poolId) view returns (uint160 sqrtPriceX96, int24 tick, uint24 protocolFee, uint24 lpFee)",
  "function getLiquidity(bytes32 poolId) view returns (uint128)",
]);
// v3's slot0 has a wider feeProtocol than some forks, so only the leading fields are used.

const V3_FEES = [100, 500, 3000, 10_000] as const;
const V4_KEYS = [[100, 1], [500, 10], [3000, 60], [10_000, 200]] as const;

export interface Pool {
  venue: (typeof DEX_VENUES)[number];
  /** Pool contract, or the pool id for Uniswap v4. */
  pool: string;
  feePips: number;
  /** Quote tokens per whole token, truncated to 18 places. Null if the pool has no price or nothing to trade at it. */
  price: Amount | null;
  /** Active liquidity (L) at the current tick, for concentrated pools. */
  activeLiquidity: string | null;
  tick: number | null;
  /** Balances held by the pool. Null for v4, whose pools share one vault. */
  reserves: { token: Amount; quote: Amount } | null;
}

/** Converts sqrt(token1/token0) in Q64.96 into quote-per-token for whole units, exactly up to the last place. */
export function priceFromSqrt(sqrtPriceX96: bigint, tokenIs0: boolean, tokenDecimals: number, quoteDecimals: number): Amount | null {
  if (sqrtPriceX96 === 0n) return null;
  const [squared, q192] = [sqrtPriceX96 * sqrtPriceX96, 1n << 192n];
  const [n, d] = tokenIs0 ? [squared, q192] : [q192, squared];
  return ratio(n * 10n ** BigInt(tokenDecimals), d * 10n ** BigInt(quoteDecimals));
}

const sortTokens = (a: Address, b: Address): [Address, Address] => (a.toLowerCase() < b.toLowerCase() ? [a, b] : [b, a]);

export function v4PoolId(currency0: Address, currency1: Address, fee: number, tickSpacing: number, hooks: Address = zeroAddress) {
  return keccak256(
    encodeAbiParameters(
      [{ type: "address" }, { type: "address" }, { type: "uint24" }, { type: "int24" }, { type: "address" }],
      [currency0, currency1, fee, tickSpacing, hooks],
    ),
  );
}

interface Pair {
  chain: ChainContext;
  token: TokenInfo;
  quote: TokenInfo;
  blockNumber: bigint;
}

async function balances({ chain, token, quote, blockNumber }: Pair, pool: Address) {
  const balance = (t: TokenInfo) =>
    rpc(chain.client.readContract({ address: t.address, abi: erc20Abi, functionName: "balanceOf", args: [pool], blockNumber }));
  const [t, q] = await Promise.all([balance(token), balance(quote)]);
  return { token: amountFromUnits(t, token.decimals), quote: amountFromUnits(q, quote.decimals) };
}

async function v2Pools(pair: Pair, factory: Address): Promise<Pool[]> {
  const { chain, token, quote, blockNumber } = pair;
  const read = chain.client.readContract;
  const pool = await rpc(read({ address: factory, abi, functionName: "getPair", args: [token.address, quote.address], blockNumber }));
  if (pool === zeroAddress) return [];
  const [r0, r1] = await rpc(read({ address: pool, abi, functionName: "getReserves", blockNumber }));
  const [t, q] = isAddressEqual(sortTokens(token.address, quote.address)[0], token.address) ? [r0, r1] : [r1, r0];
  return [{
    venue: "uniswap-v2",
    pool,
    feePips: 3000,
    price: t === 0n || q === 0n ? null : ratio(q * 10n ** BigInt(token.decimals), t * 10n ** BigInt(quote.decimals)),
    activeLiquidity: null,
    tick: null,
    reserves: { token: amountFromUnits(t, token.decimals), quote: amountFromUnits(q, quote.decimals) },
  }];
}

async function v3Pools(pair: Pair, factory: Address): Promise<Pool[]> {
  const { chain, token, quote, blockNumber } = pair;
  const read = chain.client.readContract;
  const tokenIs0 = isAddressEqual(sortTokens(token.address, quote.address)[0], token.address);
  const pools = await Promise.all(
    V3_FEES.map(async (fee): Promise<Pool | null> => {
      const pool = await rpc(read({ address: factory, abi, functionName: "getPool", args: [token.address, quote.address, fee], blockNumber }));
      if (pool === zeroAddress) return null;
      const [slot0, liquidity, reserves] = await Promise.all([
        rpc(read({ address: pool, abi, functionName: "slot0", blockNumber })),
        rpc(read({ address: pool, abi, functionName: "liquidity", blockNumber })),
        balances(pair, pool),
      ]);
      return {
        venue: "uniswap-v3", pool, feePips: fee, tick: slot0[1], reserves,
        price: liquidity === 0n ? null : priceFromSqrt(slot0[0], tokenIs0, token.decimals, quote.decimals),
        activeLiquidity: liquidity.toString(),
      };
    }),
  );
  return pools.filter((pool) => pool !== null);
}

async function v4Pools(pair: Pair, stateView: Address): Promise<Pool[]> {
  const { chain, token, quote, blockNumber } = pair;
  const read = chain.client.readContract;
  // v4 pools usually hold native ETH rather than WETH, and the two are worth the same.
  const native = (a: Address) => (isAddressEqual(a, chain.config.weth) ? zeroAddress : a);
  const pairs = [[token.address, quote.address] as const];
  if (native(token.address) !== token.address || native(quote.address) !== quote.address)
    pairs.push([native(token.address), native(quote.address)]);
  const pools = await Promise.all(
    pairs.flatMap(([t, q]) => {
      const [currency0, currency1] = sortTokens(t, q);
      return V4_KEYS.map(async ([fee, tickSpacing]): Promise<Pool | null> => {
        const id = v4PoolId(currency0, currency1, fee, tickSpacing);
        const [slot0, liquidity] = await Promise.all([
          rpc(read({ address: stateView, abi, functionName: "getSlot0", args: [id], blockNumber })),
          rpc(read({ address: stateView, abi, functionName: "getLiquidity", args: [id], blockNumber })),
        ]);
        if (slot0[0] === 0n) return null; // never initialized
        return {
          venue: "uniswap-v4", pool: id, feePips: slot0[3], tick: slot0[1], reserves: null,
          price: liquidity === 0n ? null : priceFromSqrt(slot0[0], isAddressEqual(currency0, t), token.decimals, quote.decimals),
          activeLiquidity: liquidity.toString(),
        };
      });
    }),
  );
  return pools.filter((pool) => pool !== null);
}

export async function readDex(chain: ChainContext, input: DexInput): Promise<HandlerResult> {
  const { config } = chain;
  const quoteAddress = getAddress(input.quote ?? config.usdg);
  if (isAddressEqual(input.token, quoteAddress)) throw new CanonError("INVALID_REQUEST", "token and quote must differ");
  const adapters = {
    "uniswap-v2": config.uniswapV2Factory && ((pair: Pair) => v2Pools(pair, config.uniswapV2Factory as Address)),
    "uniswap-v3": config.uniswapV3Factory && ((pair: Pair) => v3Pools(pair, config.uniswapV3Factory as Address)),
    "uniswap-v4": config.uniswapV4StateView && ((pair: Pair) => v4Pools(pair, config.uniswapV4StateView as Address)),
  };
  if (input.venue !== "all" && !adapters[input.venue])
    throw new CanonError("SOURCE_NOT_CONFIGURED", `${input.venue} has no configured address`);

  const snapshot = await takeSnapshot(chain);
  const [token, quote] = await Promise.all([requireToken(chain, input.token), requireToken(chain, quoteAddress)]);
  const pair: Pair = { chain, token, quote, blockNumber: snapshot.blockNumber };
  const wanted = DEX_VENUES.filter((venue) => input.venue === "all" || venue === input.venue);
  const venues = await Promise.all(
    wanted.map(async (venue) => {
      const adapter = adapters[venue];
      if (!adapter) return { venue, status: "not_configured", pools: [] };
      const pools = await adapter(pair);
      return { venue, status: pools.length ? "ok" : "no_pool", pools };
    }),
  );
  const pools = venues.flatMap((v) => v.pools);
  // Depth is only comparable where the pool's own quote balance is known, and v4 cannot report that.
  const deepest = pools
    .filter((p) => p.price && p.reserves)
    .sort((a, b) => (BigInt(b.reserves?.quote.units ?? 0) > BigInt(a.reserves?.quote.units ?? 0) ? 1 : -1))[0];
  return {
    request: { ...input, quote: quoteAddress },
    data: {
      token,
      quote,
      venues: venues.map(({ venue, status, pools: found }) => ({ venue, status, poolCount: found.length })),
      pools,
      reference: deepest ? { venue: deepest.venue, pool: deepest.pool, price: deepest.price, basis: "deepest_quote_balance" } : null,
      coverage: "Uniswap v2 pairs, v3 pools at 4 standard fee tiers, and v4 pools at 4 standard keys without hooks",
      blockNumber: snapshot.blockNumber.toString(),
    },
    sources: [chainSource(snapshot, `${config.explorerUrl}/token/${input.token}`)],
    freshness: assessFreshness(snapshot.observedAt, 120, new Date()),
  };
}
