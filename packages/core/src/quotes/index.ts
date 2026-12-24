import { erc20Abi, parseAbi } from "viem";
import { z } from "zod";
import { type ChainContext, chainSource, optionalRead, takeSnapshot } from "../chain/config.js";
import { type Amount, amountFromDecimal, amountFromUnits, exactDecimal } from "../decimal.js";
import type { HandlerResult, Source, Warning } from "../envelope.js";
import { CanonError } from "../errors.js";
import { type HttpOptions, fetchDocument } from "../http.js";
import type { Cell } from "../normalize/cells.js";
import { parseJsonExact } from "../normalize/parsers.js";

export const QUOTE_SOURCES = ["chainlink", "finnhub", "twelvedata"] as const;
export type QuoteSource = (typeof QUOTE_SOURCES)[number];

export const quoteInput = z.strictObject({
  symbol: z.string().trim().toUpperCase().regex(/^[A-Z][A-Z0-9.-]{0,9}$/, "Expected a ticker such as AAPL").describe("US equity ticker"),
  source: z.enum(["auto", ...QUOTE_SOURCES]).default("auto")
    .describe("auto uses the onchain Chainlink feed if there is one, then the configured offchain providers"),
});
export type QuoteInput = z.infer<typeof quoteInput>;

export interface QuoteConfig {
  finnhubApiKey: string | null;
  twelveDataApiKey: string | null;
  http: HttpOptions;
  maxAgeSeconds: number;
}

interface Quote {
  price: Amount;
  /**
   * per_share: one underlying share. per_token: one Stock Token, which stands for uiMultiplier shares.
   * They differ after dividends and splits and must not be mixed.
   */
  basis: "per_share" | "per_token";
  observedAt: Date | null;
  source: Source;
  detail: Record<string, unknown>;
  checks: string[];
}

type Adapter = (symbol: string) => Promise<Quote>;

const feedAbi = parseAbi([
  "function description() view returns (string)",
  "function decimals() view returns (uint8)",
  "function latestRoundData() view returns (uint80 roundId, int256 answer, uint256 startedAt, uint256 updatedAt, uint80 answeredInRound)",
]);
const multiplierAbi = parseAbi(["function uiMultiplier() view returns (uint256)", "function oraclePaused() view returns (bool)"]);

function chainlink(chain: ChainContext, maxAgeSeconds: number): Adapter {
  return async (symbol) => {
    const listing = chain.config.equities[symbol];
    if (!listing) throw new CanonError("NOT_FOUND", `No Chainlink feed is configured for ${symbol}`);
    const snapshot = await takeSnapshot(chain);
    const at = { blockNumber: snapshot.blockNumber };
    const read = chain.client.readContract;
    const [description, decimals, round, tokenSymbol, multiplier, paused] = await Promise.all([
      optionalRead(read({ address: listing.feed, abi: feedAbi, functionName: "description", ...at })),
      optionalRead(read({ address: listing.feed, abi: feedAbi, functionName: "decimals", ...at })),
      optionalRead(read({ address: listing.feed, abi: feedAbi, functionName: "latestRoundData", ...at })),
      optionalRead(read({ address: listing.token, abi: erc20Abi, functionName: "symbol", ...at })),
      optionalRead(read({ address: listing.token, abi: multiplierAbi, functionName: "uiMultiplier", ...at })),
      optionalRead(read({ address: listing.token, abi: multiplierAbi, functionName: "oraclePaused", ...at })),
    ]);
    if (!round || decimals === null) throw new CanonError("UPSTREAM_INVALID", `The address configured for ${symbol} is not a Chainlink feed`);
    // Guards against a wrong or outdated address in the configuration. Robinhood Chain feeds are named
    // either "Robinhood AAPL / USD" or "RHNVDA / USD".
    const described = new RegExp(`(^|[^A-Z])(RH)?${symbol.replace(/[.-]/g, "\\$&")}([^A-Z]|$)`);
    if (!description || !described.test(description.toUpperCase()) || !/USD/i.test(description))
      throw new CanonError("UPSTREAM_INVALID", `The feed configured for ${symbol} describes itself as something else`);
    if (tokenSymbol?.toUpperCase() !== symbol)
      throw new CanonError("UPSTREAM_INVALID", `The token configured for ${symbol} reports a different symbol`);
    // Set while a split or dividend is processed. A paused feed can still return a price that must not be trusted.
    if (paused) throw new CanonError("UPSTREAM_UNAVAILABLE", `The ${symbol} price oracle is paused for a corporate action`);
    const [roundId, answer, , updatedAt] = round;
    if (answer <= 0n || updatedAt === 0n) throw new CanonError("UPSTREAM_INVALID", `The ${symbol} feed has no valid answer`);
    const observedAt = new Date(Number(updatedAt) * 1000);
    return {
      price: amountFromUnits(answer, decimals),
      basis: "per_token",
      observedAt,
      source: {
        ...chainSource(snapshot, `${chain.config.explorerUrl}/address/${listing.feed}`, "Chainlink Data Feed"),
        observedAt: observedAt.toISOString(),
        maxAgeSeconds,
      },
      // Not every token has a pause switch, and a check that could not run is not listed.
      checks: ["chain_id", "feed_matches_symbol", "token_matches_symbol", "price_positive", ...(paused === false ? ["oracle_not_paused"] : [])],
      detail: {
        feed: listing.feed, feedDescription: description, roundId: roundId.toString(), token: listing.token,
        uiMultiplier: multiplier === null ? null : amountFromUnits(multiplier, 18),
      },
    };
  };
}

const field = (json: Cell, name: string): string | null => {
  const value = typeof json === "object" && json !== null && !Array.isArray(json) && Object.hasOwn(json, name) ? json[name] : null;
  return typeof value === "string" ? value : null;
};

function positivePrice(raw: string | null, provider: string, symbol: string): Amount {
  const plain = raw === null ? null : exactDecimal(raw);
  if (plain === null) throw new CanonError("UPSTREAM_INVALID", `${provider} returned no price for ${symbol}`);
  if (plain === "0" || plain.startsWith("-")) throw new CanonError("NOT_FOUND", `${provider} has no quote for ${symbol}`);
  return amountFromDecimal(plain);
}

const optionalAmount = (raw: string | null): Amount | null => {
  const plain = raw === null ? null : exactDecimal(raw);
  return plain === null || plain === "0" ? null : amountFromDecimal(plain);
};

const epoch = (raw: string | null): Date | null => (raw && /^[1-9]\d{8,10}$/.test(raw) ? new Date(Number(raw) * 1000) : null);

export function parseFinnhub(text: string, symbol: string) {
  const json = parseJsonExact(text);
  return {
    price: positivePrice(field(json, "c"), "Finnhub", symbol),
    observedAt: epoch(field(json, "t")),
    detail: { open: optionalAmount(field(json, "o")), high: optionalAmount(field(json, "h")), low: optionalAmount(field(json, "l")), previousClose: optionalAmount(field(json, "pc")) },
  };
}

export function parseTwelveData(text: string, symbol: string) {
  const json = parseJsonExact(text);
  // Twelve Data reports errors in the body of a 200 response.
  if (field(json, "status") === "error") {
    const code = field(json, "code");
    if (code === "404" || code === "400") throw new CanonError("NOT_FOUND", `Twelve Data has no quote for ${symbol}`);
    throw new CanonError("UPSTREAM_UNAVAILABLE", `Twelve Data refused the request (code ${code ?? "unknown"})`);
  }
  if (field(json, "symbol")?.toUpperCase() !== symbol || field(json, "currency") !== "USD")
    throw new CanonError("UPSTREAM_INVALID", `Twelve Data answered for a different instrument than ${symbol}`);
  return {
    price: positivePrice(field(json, "close"), "Twelve Data", symbol),
    observedAt: epoch(field(json, "last_quote_at") ?? field(json, "timestamp")),
    detail: { open: optionalAmount(field(json, "open")), high: optionalAmount(field(json, "high")), low: optionalAmount(field(json, "low")), previousClose: optionalAmount(field(json, "previous_close")) },
  };
}

function httpAdapter(
  name: string,
  url: (symbol: string) => string,
  headers: Record<string, string>,
  parse: typeof parseFinnhub,
  config: QuoteConfig,
  checks: string[],
): Adapter {
  return async (symbol) => {
    const document = await fetchDocument(url(encodeURIComponent(symbol)), config.http, { name, headers, maxAgeSeconds: config.maxAgeSeconds });
    const parsed = parse(document.text, symbol);
    return {
      ...parsed,
      basis: "per_share",
      checks,
      source: { ...document.source, observedAt: parsed.observedAt?.toISOString() ?? null },
    };
  };
}

export function createQuoteReader(chain: ChainContext, config: QuoteConfig) {
  const adapters: Record<QuoteSource, Adapter | null> = {
    chainlink: chainlink(chain, config.maxAgeSeconds),
    finnhub: config.finnhubApiKey
      ? httpAdapter("Finnhub", (s) => `https://finnhub.io/api/v1/quote?symbol=${s}`, { "x-finnhub-token": config.finnhubApiKey }, parseFinnhub, config, ["price_positive"])
      : null,
    twelvedata: config.twelveDataApiKey
      ? httpAdapter("Twelve Data", (s) => `https://api.twelvedata.com/quote?symbol=${s}`, { authorization: `apikey ${config.twelveDataApiKey}` }, parseTwelveData, config, ["instrument_matches_symbol", "price_positive"])
      : null,
  };

  return {
    configured: QUOTE_SOURCES.filter((name) => adapters[name]),
    /** `run` starts each source in turn, so that a caller can queue them apart from each other. */
    async read(input: QuoteInput, run: <T>(source: QuoteSource, work: () => Promise<T>) => Promise<T> = (_, work) => work()): Promise<HandlerResult> {
      const order = input.source === "auto" ? QUOTE_SOURCES.filter((name) => adapters[name]) : [input.source];
      const skipped: { source: string; code: string; reason: string }[] = [];
      // Falling back changes what the price means, so it is part of the signed answer.
      const warnings = (): Warning[] => skipped.map((s) => ({ code: "source_skipped", message: `${s.source}: ${s.reason}`, field: null }));
      let last: CanonError | undefined;
      for (const name of order) {
        const adapter = adapters[name];
        if (!adapter) throw new CanonError("SOURCE_NOT_CONFIGURED", `The ${name} quote source needs an API key that is not configured`);
        try {
          const quote = await run(name, () => adapter(input.symbol));
          return {
            request: { ...input },
            data: {
              symbol: input.symbol, currency: "USD", price: quote.price, basis: quote.basis, provider: name, ...quote.detail,
            },
            sources: [quote.source],
            checks: quote.checks,
            warnings: warnings(),
          };
        } catch (error) {
          // Being busy says nothing about the source. Another one can mean a different price, so it is no way out.
          if (!(error instanceof CanonError) || error.code === "OVERLOADED") throw error;
          last = error;
          skipped.push({ source: name, code: error.code, reason: error.message });
        }
      }
      if (skipped.length === 1 && last) throw last;
      const outage = skipped.some((s) => s.code !== "NOT_FOUND");
      throw new CanonError(outage ? "UPSTREAM_UNAVAILABLE" : "NOT_FOUND",
        `No source could quote ${input.symbol}: ${skipped.map((s) => `${s.source}: ${s.reason}`).join("; ")}`);
    },
  };
}
