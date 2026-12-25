import { type ChainConfig, DEFAULT_EQUITIES, type EndpointPath, ROBINHOOD_CHAIN_ID, ROBINHOOD_DEFAULTS } from "@canon/core";
import { type Address, type Hex, getAddress, isAddress } from "viem";
import { z } from "zod";
import { type SharedRange, parseSharedRanges } from "./callers.js";

// An empty value in a .env file means "not set".
const unset = (value: unknown) => (value === "" ? undefined : value);
const optional = <T extends z.ZodType>(schema: T) => z.preprocess(unset, schema.optional());
const withDefault = <T extends z.ZodType>(schema: T, value: z.input<T>) => z.preprocess((v) => unset(v) ?? value, schema);

const address = z.string().refine((v) => isAddress(v), "must be a valid address").transform((v): Address => getAddress(v));
const venueAddress = z.union([z.literal("off").transform(() => null), address]);
const privateKey = z.string().regex(/^0x[0-9a-fA-F]{64}$/, "must be a 0x-prefixed 32-byte hex key").transform((v) => v as Hex);
const flag = z.enum(["true", "false"]).transform((v) => v === "true");
const int = (min: number, max: number) => z.coerce.number().int().min(min).max(max);
const usdg = z.string().regex(/^\d{1,9}(\.\d{1,6})?$/, "must be a USDG amount with at most 6 decimals");
const httpUrl = z.url({ protocol: /^https?$/ }).transform((v) => v.replace(/\/$/, ""));
const fourInts = z.string().regex(/^\d+(,\d+){3}$/, "must be four comma-separated integers").transform((v) => v.split(",").map(Number) as [number, number, number, number]);

const schema = z.object({
  NODE_ENV: withDefault(z.enum(["development", "test", "production"]), "development"),
  HOST: withDefault(z.string(), "127.0.0.1"),
  PORT: withDefault(int(0, 65_535), 4000),
  LOG_LEVEL: withDefault(z.enum(["fatal", "error", "warn", "info", "debug", "trace", "silent"]), "info"),
  PUBLIC_API_URL: optional(httpUrl),
  CORS_ORIGINS: withDefault(z.string(), "http://localhost:3000"),
  TRUST_PROXY_HOPS: withDefault(int(0, 10), 0),
  SHARED_IPV6_RANGES: withDefault(
    z.string().transform((text, ctx): SharedRange[] => {
      const ranges = parseSharedRanges(text);
      if (!ranges) ctx.addIssue({ code: "custom", message: "must be entries like 2001:db8::/32=124, where one customer gets a /65 to /128" });
      return ranges ?? z.NEVER;
    }),
    "",
  ),
  DATABASE_URL: withDefault(z.string().regex(/^(file:|postgres(ql)?:\/\/|:memory:$)/, "must start with file: or postgres://"), "file:./canon.db"),

  CHAIN_ID: withDefault(int(1, Number.MAX_SAFE_INTEGER), ROBINHOOD_CHAIN_ID),
  RPC_URL: withDefault(httpUrl, ROBINHOOD_DEFAULTS.rpcUrl),
  RPC_URL_SECOND: optional(httpUrl),
  EXPLORER_URL: withDefault(httpUrl, ROBINHOOD_DEFAULTS.explorerUrl),
  USDG_ADDRESS: withDefault(address, ROBINHOOD_DEFAULTS.usdg),
  WETH_ADDRESS: withDefault(address, ROBINHOOD_DEFAULTS.weth),
  UNISWAP_V2_FACTORY: withDefault(venueAddress, ROBINHOOD_DEFAULTS.uniswapV2Factory),
  UNISWAP_V3_FACTORY: withDefault(venueAddress, ROBINHOOD_DEFAULTS.uniswapV3Factory),
  UNISWAP_V4_STATE_VIEW: withDefault(venueAddress, ROBINHOOD_DEFAULTS.uniswapV4StateView),
  AERO_SLIPSTREAM_FACTORY: withDefault(venueAddress, ROBINHOOD_DEFAULTS.aero.slipstreamFactory),
  AERO_VOLATILE_FACTORY: withDefault(venueAddress, ROBINHOOD_DEFAULTS.aero.volatileFactory),
  RAMSES_V3_FACTORY: withDefault(venueAddress, ROBINHOOD_DEFAULTS.ramses.v3Factory),
  RAMSES_PAIR_FACTORY: withDefault(venueAddress, ROBINHOOD_DEFAULTS.ramses.pairFactory),
  RAMSES_DLMM_FACTORY: withDefault(venueAddress, ROBINHOOD_DEFAULTS.ramses.dlmmFactory),
  EQUITY_LISTINGS: withDefault(
    z.string().transform((text, ctx) => {
      try {
        return z.record(z.string().regex(/^[A-Z][A-Z0-9.-]{0,9}$/), z.strictObject({ token: address, feed: address })).parse(JSON.parse(text));
      } catch {
        ctx.addIssue({ code: "custom", message: 'must be JSON like {"AAPL":{"token":"0x…","feed":"0x…"}}' });
        return z.NEVER;
      }
    }),
    JSON.stringify(DEFAULT_EQUITIES),
  ),

  ORACLE_PRIVATE_KEY: optional(privateKey),
  // Signs what nobody paid for, so that the checker and the payers of a call can tell it apart by its signer.
  FREE_SIGNER_PRIVATE_KEY: optional(privateKey),
  ENVELOPE_TTL_SECONDS: withDefault(int(5, 86_400), 300),

  FINNHUB_API_KEY: optional(z.string()),
  TWELVE_DATA_API_KEY: optional(z.string()),
  QUOTE_MAX_AGE_SECONDS: withDefault(int(1, 604_800), 86_400),
  SEC_USER_AGENT: optional(z.string().regex(/@/, "must include a contact email, as the SEC requires")),
  OUTBOUND_USE_ENV_PROXY: withDefault(flag, "false"),
  HTTP_TIMEOUT_MS: withDefault(int(500, 60_000), 10_000),

  WITNESS_DATABASE_URL: optional(z.string().regex(/^postgres(ql)?:\/\//, "must start with postgres://")),

  // The list of operators that this installation trusts, as `operator hash` prints it. Later lists have to follow from it.
  OPERATOR_LIST: optional(z.string().regex(/^[1-9]\d{0,8}:0x[0-9a-f]{64}$/, "must be a version and a hash, like 1:0x…")),

  // Signs what the API adds to the history of the witness. Operators approve its address in their list.
  HISTORY_PRIVATE_KEY: optional(privateKey),
  HISTORY_SIGNER_URL: optional(httpUrl),
  HISTORY_SIGNER_TOKEN: optional(z.string()),

  // The payment checker, which has to confirm each decision that the API proposes: see apps/checker.
  CHECKER_URL: optional(httpUrl),
  CHECKER_TOKEN: optional(z.string().min(32, "must have at least 32 characters")),

  // The two keepers, first and second, who record the outcome of each payment: see apps/keeper.
  KEEPER_URLS: optional(z.string().transform((text, ctx): [string, string] => {
    const urls = text.split(",").map((url) => url.trim().replace(/\/$/, ""));
    if (urls.length !== 2 || urls.some((url) => !URL.canParse(url) || !/^https?:$/.test(new URL(url).protocol))) ctx.addIssue({ code: "custom", message: "must be two URLs with a comma between them" });
    return urls as [string, string];
  })),

  X402_ENFORCE: withDefault(flag, "false"),
  X402_PAY_TO: optional(address),
  X402_FACILITATOR_URL: optional(httpUrl),
  X402_FACILITATOR_TOKEN: optional(z.string()),
  X402_FACILITATOR_PRIVATE_KEY: optional(privateKey),
  X402_MAX_SETTLEMENT_GAS: withDefault(int(50_000, 5_000_000), 250_000),
  X402_ASSET_NAME: withDefault(z.string(), "Global Dollar"),
  X402_ASSET_VERSION: withDefault(z.string(), "1"),
  X402_CONFIRMATIONS: withDefault(int(1, 10_000), 10),
  PRICE_NORMALIZE: withDefault(usdg, "0.01"),
  PRICE_QUOTE: withDefault(usdg, "0.005"),
  PRICE_DEX: withDefault(usdg, "0.005"),
  PRICE_WALLET: withDefault(usdg, "0.002"),
  PRICE_TX: withDefault(usdg, "0.002"),

  REGISTRY_ADDRESS: optional(address),
  STAKING_ADDRESS: optional(address),
  CHECKPOINT_PRIVATE_KEY: optional(privateKey),
  CHECKPOINT_INTERVAL_SECONDS: withDefault(int(0, 604_800), 0),
  TIER_RATE_LIMITS: withDefault(fourInts, "60,300,1200,6000"),
  TIER_DISCOUNT_BPS: withDefault(fourInts, "0,500,1500,3000"),
  MAX_CONCURRENT_READS: withDefault(int(1, 10_000), 32),
  MAX_CONCURRENT_DOCUMENTS: withDefault(int(1, 1_000), 16),
  MAX_DOCUMENTS_PER_CALLER: withDefault(int(1, 1_000), 4),
  MAX_CONCURRENT_PROVIDER_READS: withDefault(int(1, 1_000), 8),
  MAX_PROVIDER_READS_PER_CALLER: withDefault(int(1, 1_000), 4),
  READ_QUEUE_SIZE: withDefault(int(0, 100_000), 500),
  READ_QUEUE_TIMEOUT_MS: withDefault(int(100, 30_000), 10_000),
});

export type Env = z.infer<typeof schema>;

export interface Config {
  env: Env;
  chain: ChainConfig;
  /** Base price of each endpoint, in USDG units. */
  prices: Record<EndpointPath, bigint>;
  corsOrigins: string[];
  publicUrl: string;
}

const sameServer = (a: string, b: string) => URL.canParse(a) && URL.canParse(b) && new URL(a).host === new URL(b).host;
/** Two names under one domain are most likely one company. That two companies share nothing, nobody can check here. */
const provider = (url: string) => {
  const { hostname } = new URL(url);
  return /^[\d.]+$|:/.test(hostname) ? hostname : hostname.split(".").slice(-2).join(".");
};
const USDG_DECIMALS = 6;
const toUnits = (decimal: string): bigint => {
  const [whole = "0", fraction = ""] = decimal.split(".");
  return BigInt(whole + fraction.padEnd(USDG_DECIMALS, "0"));
};

/** Reads and checks the environment. Error messages name variables but never print their values. */
export function loadConfig(source: Record<string, string | undefined>): Config {
  const parsed = schema.safeParse(source);
  if (!parsed.success)
    throw new Error(`Invalid configuration:\n${parsed.error.issues.map((i) => `  ${i.path.join(".")}: ${i.code === "custom" || i.code === "invalid_format" ? i.message : "has an invalid value"}`).join("\n")}`);
  const env = parsed.data;
  const problems: string[] = [];
  const corsOrigins = env.CORS_ORIGINS.split(",").map((o) => o.trim()).filter(Boolean);
  for (const origin of corsOrigins)
    if (!URL.canParse(origin) || new URL(origin).origin !== origin) problems.push("CORS_ORIGINS: each entry must be a bare origin such as https://example.com");
  if (env.X402_ENFORCE) {
    if (!env.X402_PAY_TO) problems.push("X402_PAY_TO: required when X402_ENFORCE=true");
    if (!env.X402_FACILITATOR_URL === !env.X402_FACILITATOR_PRIVATE_KEY)
      problems.push("X402_FACILITATOR_URL or X402_FACILITATOR_PRIVATE_KEY: set exactly one when X402_ENFORCE=true");
  }
  if (env.X402_ENFORCE && env.WITNESS_DATABASE_URL && !env.OPERATOR_LIST) problems.push("OPERATOR_LIST: required with WITNESS_DATABASE_URL, because the witness cannot check who its operators are");
  if (env.X402_ENFORCE && env.WITNESS_DATABASE_URL && !env.HISTORY_PRIVATE_KEY === !env.HISTORY_SIGNER_URL) problems.push("HISTORY_SIGNER_URL or HISTORY_PRIVATE_KEY: set exactly one with WITNESS_DATABASE_URL");
  if (env.X402_ENFORCE && env.WITNESS_DATABASE_URL && !(env.CHECKER_URL && env.CHECKER_TOKEN)) problems.push("CHECKER_URL and CHECKER_TOKEN: required with WITNESS_DATABASE_URL, because the API cannot decide anything alone");
  if (env.KEEPER_URLS && sameServer(...env.KEEPER_URLS)) problems.push("KEEPER_URLS: must be two keepers, on two servers");
  if (env.X402_ENFORCE && env.KEEPER_URLS && !env.WITNESS_DATABASE_URL) problems.push("KEEPER_URLS: needs WITNESS_DATABASE_URL, because the keepers record what was decided there");
  if (env.X402_ENFORCE && env.KEEPER_URLS && !env.ORACLE_PRIVATE_KEY) problems.push("KEEPER_URLS: needs ORACLE_PRIVATE_KEY, because the operators approve its address");
  if (env.HISTORY_PRIVATE_KEY && [env.ORACLE_PRIVATE_KEY, env.CHECKPOINT_PRIVATE_KEY, env.X402_FACILITATOR_PRIVATE_KEY].some((key) => key?.toLowerCase() === env.HISTORY_PRIVATE_KEY?.toLowerCase())) problems.push("HISTORY_PRIVATE_KEY: must be a key of its own");
  if (env.FREE_SIGNER_PRIVATE_KEY && [env.ORACLE_PRIVATE_KEY, env.CHECKPOINT_PRIVATE_KEY, env.X402_FACILITATOR_PRIVATE_KEY, env.HISTORY_PRIVATE_KEY].some((key) => key?.toLowerCase() === env.FREE_SIGNER_PRIVATE_KEY?.toLowerCase())) problems.push("FREE_SIGNER_PRIVATE_KEY: must be a key of its own");
  // The gas wallet's nonces are planned ahead, so nothing else may send transactions from it.
  if (env.X402_FACILITATOR_PRIVATE_KEY && [env.ORACLE_PRIVATE_KEY, env.CHECKPOINT_PRIVATE_KEY].some((key) => key?.toLowerCase() === env.X402_FACILITATOR_PRIVATE_KEY?.toLowerCase()))
    problems.push("X402_FACILITATOR_PRIVATE_KEY: must be a wallet of its own, not the signer or the checkpoint wallet");
  if (env.CHECKPOINT_INTERVAL_SECONDS > 0 && !(env.REGISTRY_ADDRESS && (env.CHECKPOINT_PRIVATE_KEY ?? env.ORACLE_PRIVATE_KEY)))
    problems.push("CHECKPOINT_INTERVAL_SECONDS: needs REGISTRY_ADDRESS and ORACLE_PRIVATE_KEY or CHECKPOINT_PRIVATE_KEY");
  if (env.TIER_DISCOUNT_BPS.some((bps) => bps > 10_000)) problems.push("TIER_DISCOUNT_BPS: values cannot exceed 10000");
  if (env.TIER_RATE_LIMITS.some((n) => n < 1)) problems.push("TIER_RATE_LIMITS: values must be positive");
  if (env.RPC_URL_SECOND && (sameServer(env.RPC_URL, env.RPC_URL_SECOND) || (env.NODE_ENV === "production" && provider(env.RPC_URL) === provider(env.RPC_URL_SECOND))))
    problems.push("RPC_URL_SECOND: must be another provider than RPC_URL, because it checks what that one says");
  if (env.NODE_ENV === "production") {
    if (!env.ORACLE_PRIVATE_KEY) problems.push("ORACLE_PRIVATE_KEY: required in production");
    if (env.X402_ENFORCE && !env.FREE_SIGNER_PRIVATE_KEY) problems.push("FREE_SIGNER_PRIVATE_KEY: required in production when X402_ENFORCE=true");
    if (env.CHECKER_URL && !env.CHECKER_URL.startsWith("https://")) problems.push("CHECKER_URL: an https URL is required in production");
    if (env.X402_ENFORCE && !env.KEEPER_URLS) problems.push("KEEPER_URLS: required in production when X402_ENFORCE=true, because no paid response counts without both keepers");
    if (env.KEEPER_URLS?.some((url) => !url.startsWith("https://"))) problems.push("KEEPER_URLS: https URLs are required in production");
    if (env.X402_ENFORCE && !env.WITNESS_DATABASE_URL) problems.push("WITNESS_DATABASE_URL: required in production when X402_ENFORCE=true");
    if (env.WITNESS_DATABASE_URL && !env.DATABASE_URL.startsWith("postgres")) problems.push("DATABASE_URL: must be Postgres in production when payments are on");
    if (env.WITNESS_DATABASE_URL && sameServer(env.WITNESS_DATABASE_URL, env.DATABASE_URL)) problems.push("WITNESS_DATABASE_URL: must not be on the same server as DATABASE_URL, or one failure affects both");
    if (env.HISTORY_PRIVATE_KEY) problems.push("HISTORY_PRIVATE_KEY: refused in production. The key has to stay in a service of its own: use HISTORY_SIGNER_URL");
    if (env.HISTORY_SIGNER_URL && !env.HISTORY_SIGNER_URL.startsWith("https://")) problems.push("HISTORY_SIGNER_URL: an https URL is required in production");
    if (!env.PUBLIC_API_URL?.startsWith("https://")) problems.push("PUBLIC_API_URL: an https URL is required in production");
  }
  if (problems.length) throw new Error(`Invalid configuration:\n${problems.map((p) => `  ${p}`).join("\n")}`);

  return {
    env,
    corsOrigins,
    publicUrl: env.PUBLIC_API_URL ?? `http://localhost:${env.PORT}`,
    prices: {
      "/v1/normalize": toUnits(env.PRICE_NORMALIZE),
      "/v1/quote": toUnits(env.PRICE_QUOTE),
      "/v1/dex/liquidity": toUnits(env.PRICE_DEX),
      "/v1/wallet/state": toUnits(env.PRICE_WALLET),
      "/v1/tx/decode": toUnits(env.PRICE_TX),
    },
    chain: {
      chainId: env.CHAIN_ID, rpcUrl: env.RPC_URL, explorerUrl: env.EXPLORER_URL, usdg: env.USDG_ADDRESS, weth: env.WETH_ADDRESS,
      uniswapV2Factory: env.UNISWAP_V2_FACTORY, uniswapV3Factory: env.UNISWAP_V3_FACTORY, uniswapV4StateView: env.UNISWAP_V4_STATE_VIEW,
      aero: { slipstreamFactory: env.AERO_SLIPSTREAM_FACTORY, volatileFactory: env.AERO_VOLATILE_FACTORY },
      ramses: { v3Factory: env.RAMSES_V3_FACTORY, pairFactory: env.RAMSES_PAIR_FACTORY, dlmmFactory: env.RAMSES_DLMM_FACTORY },
      equities: env.EQUITY_LISTINGS, timeoutMs: env.HTTP_TIMEOUT_MS,
    },
  };
}
