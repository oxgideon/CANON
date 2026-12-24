import { type Address, encodeAbiParameters, erc20Abi, getAddress, isAddressEqual, keccak256, parseAbi, zeroAddress } from "viem";
import { z } from "zod";
import { type Amount, amountFromUnits, ratio } from "../decimal.js";
import type { HandlerResult, Warning } from "../envelope.js";
import { CanonError } from "../errors.js";
import { type ChainConfig, type ChainContext, chainSource, optionalRead, rpc, takeSnapshot } from "./config.js";
import { type TokenInfo, requireToken } from "./tokens.js";
import { addressInput } from "./wallet.js";

export const DEX_VENUES = ["uniswap-v2", "uniswap-v3", "uniswap-v4", "aero", "ramses"] as const;

export const dexInput = z.strictObject({
  token: addressInput.describe("Address of the token to price"),
  pair: addressInput.optional().describe("Address of the other token in the pair, in which the price is given (default USDG). Not a pool address"),
  venue: z.enum(["all", ...DEX_VENUES]).default("all").describe("Read only this exchange"),
});
export type DexInput = z.infer<typeof dexInput>;

const abi = parseAbi([
  "function token0() view returns (address)",
  "function getPair(address,address) view returns (address)",
  "function getReserves() view returns (uint112 reserve0, uint112 reserve1, uint32 blockTimestampLast)",
  "function getPool(address,address,uint24) view returns (address)",
  // The fields after these differ between Uniswap v3 and Aero, and are not used.
  "function slot0() view returns (uint160 sqrtPriceX96, int24 tick)",
  "function liquidity() view returns (uint128)",
  "function getSlot0(bytes32 poolId) view returns (uint160 sqrtPriceX96, int24 tick, uint24 protocolFee, uint24 lpFee)",
  "function getLiquidity(bytes32 poolId) view returns (uint128)",
  "function fee() view returns (uint24)",
]);
// Aero and Ramses look pools up by tick spacing, and their fees can change, so the fee is read from the pool.
const spacingAbi = parseAbi([
  "function getPool(address,address,int24) view returns (address)",
  "function tickSpacings() view returns (int24[])",
]);
const aeroVolatileAbi = parseAbi(["function getPool(address,address) view returns (address)"]);
const ramsesPairAbi = parseAbi([
  "function getPair(address,address,bool stable) view returns (address)",
  "function pairFee(address pair) view returns (uint256)",
]);
const dlmmAbi = parseAbi([
  "struct PairInfo { uint16 binStep; address pair; bool createdByOwner; bool ignoredForRouting; }",
  "function getAllLBPairs(address,address) view returns (PairInfo[])",
  "function getTokenX() view returns (address)",
  "function getActiveId() view returns (uint24)",
  "function getPriceFromId(uint24 id) view returns (uint256)",
  "function getReserves() view returns (uint128 reserveX, uint128 reserveY)",
  "function getStaticFeeParameters() view returns (uint16 baseFactor, uint16, uint16, uint16, uint24, uint16, uint24)",
]);

const V3_FEES = [100, 500, 3000, 10_000] as const;
/** Every spacing for which RamsesV3Factory.tickSpacingInitialFee(1..1000) was set on 2026-12-24. The factory cannot list them. */
const RAMSES_SPACINGS = [1, 5, 10, 50, 100, 200, 300, 400, 500] as const;
const V4_KEYS = [[100, 1], [500, 10], [3000, 60], [10_000, 200]] as const;

export interface Pool {
  venue: (typeof DEX_VENUES)[number];
  /** Pool contract, or the pool id for Uniswap v4. */
  pool: string;
  type: "constant_product" | "concentrated" | "liquidity_book";
  /** Hundredths of a basis point. For a liquidity book, the base fee, which rises with volatility. Null if the pool does not report one. */
  feePips: number | null;
  /** Pair tokens per whole token, truncated to 18 places. Null if the pool has no price or nothing to trade at it. */
  price: Amount | null;
  /** Active liquidity (L) at the current tick, for concentrated pools. */
  activeLiquidity: string | null;
  tick: number | null;
  /** Balances held by the pool. Null for Uniswap v4, whose pools share one vault. */
  reserves: { token: Amount; pair: Amount } | null;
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

const tokenIs0 = ({ token, quote }: Pair) => isAddressEqual(sortTokens(token.address, quote.address)[0], token.address);

async function balances({ chain, token, quote, blockNumber }: Pair, pool: Address) {
  const balance = (t: TokenInfo) =>
    rpc(chain.client.readContract({ address: t.address, abi: erc20Abi, functionName: "balanceOf", args: [pool], blockNumber }));
  const [t, q] = await Promise.all([balance(token), balance(quote)]);
  return { token: amountFromUnits(t, token.decimals), pair: amountFromUnits(q, quote.decimals) };
}

/** A pool that holds x * y = k. All of these report their reserves in token order. */
async function constantProduct(pair: Pair, venue: Pool["venue"], pool: Address, feePips: number | null): Promise<Pool> {
  const { chain, token, quote, blockNumber } = pair;
  const [r0, r1] = await rpc(chain.client.readContract({ address: pool, abi, functionName: "getReserves", blockNumber }));
  const [t, q] = tokenIs0(pair) ? [r0, r1] : [r1, r0];
  return {
    venue, pool, feePips, type: "constant_product", activeLiquidity: null, tick: null,
    price: t === 0n || q === 0n ? null : ratio(q * 10n ** BigInt(token.decimals), t * 10n ** BigInt(quote.decimals)),
    reserves: { token: amountFromUnits(t, token.decimals), pair: amountFromUnits(q, quote.decimals) },
  };
}

/** A Uniswap v3 style pool. */
async function concentrated(pair: Pair, venue: Pool["venue"], pool: Address): Promise<Pool> {
  const { chain, token, quote, blockNumber } = pair;
  const read = chain.client.readContract;
  const [slot0, liquidity, feePips, reserves] = await Promise.all([
    rpc(read({ address: pool, abi, functionName: "slot0", blockNumber })),
    rpc(read({ address: pool, abi, functionName: "liquidity", blockNumber })),
    rpc(read({ address: pool, abi, functionName: "fee", blockNumber })),
    balances(pair, pool),
  ]);
  return {
    venue, pool, feePips, type: "concentrated", tick: slot0[1], reserves, activeLiquidity: liquidity.toString(),
    price: liquidity === 0n ? null : priceFromSqrt(slot0[0], tokenIs0(pair), token.decimals, quote.decimals),
  };
}

const exists = (pool: Address) => pool !== zeroAddress;

async function v2Pools(pair: Pair, factory: Address): Promise<Pool[]> {
  const args = [pair.token.address, pair.quote.address] as const;
  const pool = await rpc(pair.chain.client.readContract({ address: factory, abi, functionName: "getPair", args, blockNumber: pair.blockNumber }));
  return exists(pool) ? [await constantProduct(pair, "uniswap-v2", pool, 3000)] : [];
}

async function v3Pools(pair: Pair, factory: Address): Promise<Pool[]> {
  const found = await Promise.all(
    V3_FEES.map((fee) =>
      rpc(pair.chain.client.readContract({ address: factory, abi, functionName: "getPool", args: [pair.token.address, pair.quote.address, fee], blockNumber: pair.blockNumber }))),
  );
  return Promise.all(found.filter(exists).map((pool) => concentrated(pair, "uniswap-v3", pool)));
}

async function bySpacing(pair: Pair, venue: Pool["venue"], factory: Address, spacings: readonly number[]): Promise<Pool[]> {
  const found = await Promise.all(
    spacings.map((spacing) =>
      rpc(pair.chain.client.readContract({ address: factory, abi: spacingAbi, functionName: "getPool", args: [pair.token.address, pair.quote.address, spacing], blockNumber: pair.blockNumber }))),
  );
  return Promise.all(found.filter(exists).map((pool) => concentrated(pair, venue, pool)));
}

async function aeroPools(pair: Pair, { slipstreamFactory, volatileFactory }: ChainConfig["aero"]): Promise<Pool[]> {
  const { client } = pair.chain;
  const { blockNumber } = pair;
  const [slipstream, volatile] = await Promise.all([
    slipstreamFactory
      ? rpc(client.readContract({ address: slipstreamFactory, abi: spacingAbi, functionName: "tickSpacings", blockNumber }))
          .then((spacings) => bySpacing(pair, "aero", slipstreamFactory, spacings))
      : [],
    volatileFactory
      ? rpc(client.readContract({ address: volatileFactory, abi: aeroVolatileAbi, functionName: "getPool", args: [pair.token.address, pair.quote.address], blockNumber }))
          .then(async (pool) => (exists(pool) ? [await constantProduct(pair, "aero", pool, null)] : []))
      : [],
  ]);
  return [...slipstream, ...volatile];
}

async function ramsesPools(pair: Pair, { v3Factory, pairFactory, dlmmFactory }: ChainConfig["ramses"]): Promise<Pool[]> {
  const { client } = pair.chain;
  const { blockNumber } = pair;
  const tokens = [pair.token.address, pair.quote.address] as const;
  const classic = async (factory: Address) => {
    const pool = await rpc(client.readContract({ address: factory, abi: ramsesPairAbi, functionName: "getPair", args: [...tokens, false], blockNumber }));
    if (!exists(pool)) return [];
    const fee = await rpc(client.readContract({ address: factory, abi: ramsesPairAbi, functionName: "pairFee", args: [pool], blockNumber }));
    return [await constantProduct(pair, "ramses", pool, Number(fee))];
  };
  const dlmm = async (factory: Address) => {
    const found = await rpc(client.readContract({ address: factory, abi: dlmmAbi, functionName: "getAllLBPairs", args: tokens, blockNumber }));
    return Promise.all(found.map((info) => liquidityBook(pair, info.pair, info.binStep)));
  };
  return (await Promise.all([v3Factory ? bySpacing(pair, "ramses", v3Factory, RAMSES_SPACINGS) : [], pairFactory ? classic(pairFactory) : [], dlmmFactory ? dlmm(dlmmFactory) : []])).flat();
}

/** Prices a Ramses DLMM pool at its active bin. The price is Y per X in raw units, as a 128.128 fixed-point number. */
async function liquidityBook({ chain, token, quote, blockNumber }: Pair, pool: Address, binStep: number): Promise<Pool> {
  const read = chain.client.readContract;
  const [tokenX, activeId, [x, y], [baseFactor]] = await Promise.all([
    rpc(read({ address: pool, abi: dlmmAbi, functionName: "getTokenX", blockNumber })),
    rpc(read({ address: pool, abi: dlmmAbi, functionName: "getActiveId", blockNumber })),
    rpc(read({ address: pool, abi: dlmmAbi, functionName: "getReserves", blockNumber })),
    rpc(read({ address: pool, abi: dlmmAbi, functionName: "getStaticFeeParameters", blockNumber })),
  ]);
  const raw = await rpc(read({ address: pool, abi: dlmmAbi, functionName: "getPriceFromId", args: [activeId], blockNumber }));
  const tokenIsX = isAddressEqual(tokenX, token.address);
  const [t, q] = tokenIsX ? [x, y] : [y, x];
  const [n, d] = tokenIsX ? [raw, 1n << 128n] : [1n << 128n, raw];
  return {
    venue: "ramses", pool, type: "liquidity_book", feePips: (baseFactor * binStep) / 100, activeLiquidity: null, tick: null,
    price: (x === 0n && y === 0n) || raw === 0n ? null : ratio(n * 10n ** BigInt(token.decimals), d * 10n ** BigInt(quote.decimals)),
    reserves: { token: amountFromUnits(t, token.decimals), pair: amountFromUnits(q, quote.decimals) },
  };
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
          venue: "uniswap-v4", pool: id, type: "concentrated", feePips: slot0[3], tick: slot0[1], reserves: null,
          price: liquidity === 0n ? null : priceFromSqrt(slot0[0], isAddressEqual(currency0, t), token.decimals, quote.decimals),
          activeLiquidity: liquidity.toString(),
        };
      });
    }),
  );
  return pools.filter((pool) => pool !== null);
}

const DEX_COVERAGE =
  "Uniswap v2 pairs, v3 pools at 4 standard fee tiers, and v4 pools at 4 standard keys without hooks. " +
  "Aero Slipstream and volatile pools. Ramses v3, volatile classic and DLMM pools. Stable-curve pools are not read.";

/** Pools holding less than this share of the largest pair balance do not count. Many are abandoned, at any price. */
const MIN_BALANCE_SHARE = 100n; // 1/100
/** How far the counted pools may be apart. Two pools can differ by the sum of their fees with nothing to gain from it. */
const MAX_SPREAD_BPS = 300n;

/**
 * One price to use for the pair, or null. Anyone can create a pool at any price and leave tokens in it, so a pool is
 * believed only if every other pool of some size agrees with it. A stranger can take the reference away like this, but
 * cannot move it further than the spread, unless they park a hundred times the balance of every honest pool.
 */
export function referencePrice(pools: Pool[]): { reference: { venue: string; pool: string; price: Amount; basis: "deepest_pair_balance" } | null; warnings: Warning[] } {
  const none = (code: string, message: string) => ({ reference: null, warnings: [{ code, message, field: "reference" }] });
  // Uniswap v4 pools share one vault, so their balances are unknown.
  const held = pools.flatMap(({ venue, pool, price, reserves }) => (price && reserves ? [{ venue, pool, price, balance: BigInt(reserves.pair.units) }] : []));
  held.sort((a, b) => (b.balance > a.balance ? 1 : b.balance < a.balance ? -1 : 0));
  const [deepest] = held;
  if (!deepest?.balance) return pools.length ? none("reference_unavailable", "No pool with a known balance has a price, so there is no reference") : { reference: null, warnings: [] };
  const counted = held.filter((p) => p.balance * MIN_BALANCE_SHARE >= deepest.balance);
  if (counted.length < 2) return none("reference_not_corroborated", "Only one pool of any size has a price, and nothing confirms it, so there is no reference");
  const prices = counted.map((p) => BigInt(p.price.units));
  const [low, high] = [prices.reduce((a, b) => (a < b ? a : b)), prices.reduce((a, b) => (a > b ? a : b))];
  if (low === 0n || high * 10_000n > low * (10_000n + MAX_SPREAD_BPS))
    return none("reference_pools_disagree", `The ${counted.length} pools of any size are more than ${MAX_SPREAD_BPS / 100n}% apart, so there is no reference`);
  const { venue, pool, price } = deepest;
  return { reference: { venue, pool, price, basis: "deepest_pair_balance" }, warnings: [] };
}

export async function readDex(chain: ChainContext, input: DexInput): Promise<HandlerResult> {
  const { config } = chain;
  const quoteAddress = getAddress(input.pair ?? config.usdg);
  if (isAddressEqual(input.token, quoteAddress)) throw new CanonError("INVALID_REQUEST", "token and pair must differ");
  const adapters = {
    "uniswap-v2": config.uniswapV2Factory && ((pair: Pair) => v2Pools(pair, config.uniswapV2Factory as Address)),
    "uniswap-v3": config.uniswapV3Factory && ((pair: Pair) => v3Pools(pair, config.uniswapV3Factory as Address)),
    "uniswap-v4": config.uniswapV4StateView && ((pair: Pair) => v4Pools(pair, config.uniswapV4StateView as Address)),
    aero: Object.values(config.aero).some(Boolean) && ((pair: Pair) => aeroPools(pair, config.aero)),
    ramses: Object.values(config.ramses).some(Boolean) && ((pair: Pair) => ramsesPools(pair, config.ramses)),
  };
  if (input.venue !== "all" && !adapters[input.venue])
    throw new CanonError("SOURCE_NOT_CONFIGURED", `${input.venue} has no configured address`);

  const snapshot = await takeSnapshot(chain);
  // "Pair" often means a pool, and a v2 pool is itself a token, so say so instead of reporting no pools for it.
  if (input.pair && (await optionalRead(chain.client.readContract({ address: input.pair, abi, functionName: "token0" }))) !== null)
    throw new CanonError("INVALID_REQUEST", "pair is a pool address. Give the address of the other token instead");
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
  const { reference, warnings } = referencePrice(pools);
  return {
    request: { ...input, pair: quoteAddress },
    data: {
      token,
      pair: quote,
      venues: venues.map(({ venue, status, pools: found }) => ({ venue, status, poolCount: found.length })),
      pools,
      reference,
      coverage: DEX_COVERAGE,
      blockNumber: snapshot.blockNumber.toString(),
    },
    sources: [chainSource(snapshot, `${config.explorerUrl}/token/${input.token}`)],
    checks: ["chain_id", "tokens_are_erc20", "pools_at_one_block", ...(reference ? ["reference_pools_agree"] : [])],
    warnings,
  };
}
