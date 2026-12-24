import { z } from "zod";
import type { EndpointPath } from "./envelope.js";

/** The published shape of `data` for each endpoint. Every response is checked against it before it is signed. */
const amount = z.strictObject({ decimal: z.string().regex(/^-?\d+(\.\d+)?$/), units: z.string().regex(/^-?\d+$/), decimals: z.int().nonnegative() });
const text = z.string().nullable();
const count = z.int().nonnegative();
const time = z.iso.datetime({ precision: 3 }).nullable();
const token = z.strictObject({ address: z.string(), symbol: text, name: text, decimals: count });

const table = {
  recordPath: text, recordCount: count, returnedCount: count,
  fields: z.array(z.strictObject({
    name: z.string(), originalName: z.string(), type: z.enum(["decimal", "boolean", "date", "timestamp", "string", "nested", "empty"]),
    unit: text, scale: count.nullable(), nullCount: count,
  })),
  records: z.array(z.record(z.string(), z.unknown())),
};
const feed = {
  standard: z.enum(["rss", "atom"]), title: text, link: text, description: text, updatedAt: time, itemCount: count, returnedCount: count,
  items: z.array(z.strictObject({ id: text, title: text, link: text, summary: text, author: text, publishedAt: time, categories: z.array(z.string()) })),
};
const edgar = z.discriminatedUnion("document", [
  z.strictObject({
    format: z.literal("sec-edgar"), document: z.literal("submissions"), company: z.record(z.string(), z.unknown()), matchedCount: count, returnedCount: count,
    filings: z.array(z.strictObject({ accessionNumber: z.string(), form: text, filingDate: text, reportDate: text, acceptedAt: text, items: z.array(z.string()), description: text, url: z.string() })),
  }),
  z.strictObject({
    format: z.literal("sec-edgar"), document: z.literal("companyfacts"), company: z.record(z.string(), z.unknown()), matchedCount: count, returnedCount: count,
    concept: z.strictObject({ taxonomy: z.string(), tag: z.string(), label: text, description: text }),
    facts: z.array(z.strictObject({ value: text, unit: z.string(), start: text, end: text, fiscalYear: text, fiscalPeriod: text, form: text, filed: text, accessionNumber: text })),
  }),
]);

const quote = { symbol: z.string(), currency: z.literal("USD"), price: amount };
const candle = { open: amount.nullable(), high: amount.nullable(), low: amount.nullable(), previousClose: amount.nullable() };

const innerCall = z.strictObject({ status: z.enum(["none", "decoded", "unknown_selector"]), selector: text, name: text, args: z.unknown() });
/** A multicall lists the calls inside it, one level deep. */
const call = innerCall.extend({ calls: z.array(innerCall).optional() });

export const DATA_SCHEMAS = {
  "/v1/normalize": z.union([
    z.strictObject({ format: z.enum(["json", "csv", "xml"]), ...table }),
    z.strictObject({ format: z.enum(["rss", "atom"]), ...feed }),
    edgar,
  ]),
  "/v1/quote": z.union([
    z.strictObject({
      ...quote, basis: z.literal("per_token"), provider: z.literal("chainlink"),
      feed: z.string(), feedDescription: z.string(), roundId: z.string(), token: z.string(), uiMultiplier: amount.nullable(),
    }),
    z.strictObject({ ...quote, basis: z.literal("per_share"), provider: z.enum(["finnhub", "twelvedata"]), ...candle }),
  ]),
  "/v1/dex/liquidity": z.strictObject({
    token, pair: token,
    venues: z.array(z.strictObject({ venue: z.string(), status: z.enum(["ok", "no_pool", "not_configured"]), poolCount: count })),
    pools: z.array(z.strictObject({
      venue: z.string(), pool: z.string(), type: z.enum(["constant_product", "concentrated", "liquidity_book"]), feePips: count.nullable(),
      price: amount.nullable(), activeLiquidity: text, tick: z.int().nullable(), reserves: z.strictObject({ token: amount, pair: amount }).nullable(),
    })),
    reference: z.strictObject({ venue: z.string(), pool: z.string(), price: amount, basis: z.literal("deepest_pair_balance") }).nullable(),
    coverage: z.string(), blockNumber: z.string(),
  }),
  "/v1/wallet/state": z.strictObject({
    address: z.string(), accountType: z.enum(["wallet", "contract", "delegated_wallet"]), delegatedTo: text, transactionCount: count,
    native: z.strictObject({ symbol: z.literal("ETH"), balance: amount }),
    tokens: z.array(z.strictObject({ address: z.string(), status: z.enum(["ok", "not_a_token"]), symbol: text, name: text, balance: amount.nullable() })),
    tokenCoverage: z.string(), blockNumber: z.string(), explorerUrl: z.string(),
  }),
  "/v1/tx/decode": z.strictObject({
    hash: z.string(), status: z.enum(["success", "reverted", "pending"]), from: z.string(), to: text, contractCreated: text, value: amount, fee: amount.nullable(),
    nonce: count, blockNumber: text, confirmations: z.string(), timestamp: time, call,
    transfers: z.array(z.strictObject({
      logIndex: count, standard: z.enum(["erc20", "erc721"]), token: z.string(), symbol: text, from: z.string(), to: z.string(),
      amount: amount.nullable(), rawValue: text, tokenId: text,
    })),
    events: z.array(z.strictObject({ logIndex: count, address: z.string(), topic: text, status: z.enum(["decoded", "unknown_event"]), name: text, standard: text, args: z.unknown() })),
    eventCount: count, explorerUrl: z.string(),
  }),
} satisfies Record<EndpointPath, z.ZodType>;
