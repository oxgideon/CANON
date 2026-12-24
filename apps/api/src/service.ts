import {
  type CanonicalEnvelope, type ChainContext, CanonError, type EnvelopeKind, type HandlerResult, type VerificationResult, amountFromUnits, createChain,
  createQuoteReader, dexInput, normalize, normalizeInput, quoteInput, readDex, readTransaction, readWallet, rpc, signEnvelope, optionalRead, txInput,
  verifyCanonicalEnvelope, walletInput, ENVELOPE_VERSION, PAYLOAD_TYPES, payloadDomain, DEFAULT_HTTP, type HttpOptions,
} from "@canon/core";
import type { SettleResponse } from "@x402/core/types";
import type { FastifyBaseLogger } from "fastify";
import type { LocalAccount } from "viem";
import { z } from "zod";
import { type Access, AccessControl, TIER_NAMES } from "./access.js";
import { Checkpoints } from "./checkpoints.js";
import type { Config } from "./config.js";
import { registryAbi, stakingAbi, vaultAbi } from "./contracts.js";
import type { Receipt, Store } from "./db/store.js";
import { PaymentGate } from "./payments.js";
import { PriorityScheduler } from "./scheduler.js";

export interface Endpoint {
  kind: EnvelopeKind;
  method: "GET" | "POST";
  path: string;
  tool: string;
  title: string;
  description: string;
  input: z.ZodType;
}

/** The one definition of every paid operation. REST routes, MCP tools, OpenAPI and llms.txt all come from here. */
export const ENDPOINTS: readonly Endpoint[] = [
  {
    kind: "normalize", method: "POST", path: "/v1/normalize", tool: "canon_normalize", title: "Normalize web data",
    description: "Convert a JSON, CSV, XML, RSS, Atom or SEC EDGAR document into typed records. Numbers become exact decimal strings. Provide the document inline or as a public https URL.",
    input: normalizeInput,
  },
  {
    kind: "stock.quote", method: "GET", path: "/v1/quote", tool: "canon_stock_quote", title: "Stock quote",
    description: "Latest US equity price from an onchain Chainlink feed or a configured market data provider. Check `basis`: a per_token price covers one Stock Token, which can differ from one share.",
    input: quoteInput,
  },
  {
    kind: "dex.liquidity", method: "GET", path: "/v1/dex/liquidity", tool: "canon_dex_liquidity", title: "DEX liquidity",
    description: "Prices and liquidity for a token against its `pair` token (USDG unless given) across Uniswap v2, v3 and v4, Aero and Ramses on Robinhood Chain, all read at one block.",
    input: dexInput,
  },
  {
    kind: "wallet.state", method: "GET", path: "/v1/wallet/state", tool: "canon_wallet_state", title: "Wallet state",
    description: "ETH, USDG, WETH, Stock Token and requested ERC-20 balances of an address on Robinhood Chain, all read at one block.",
    input: walletInput,
  },
  {
    kind: "tx.decode", method: "GET", path: "/v1/tx/decode", tool: "canon_tx_decode", title: "Decode transaction",
    description: "Status, fee, decoded call, token transfers and events of a Robinhood Chain transaction. Calls and events that are not recognized are labelled as such.",
    input: txInput,
  },
];

export const verifyInput = z.strictObject({
  envelope: z.record(z.string(), z.unknown()).describe("A complete CANON envelope, exactly as received"),
  expectedSigner: z.string().regex(/^0x[0-9a-fA-F]{40}$/).optional().describe("Signer to require (default: this oracle's signer)"),
});

export interface CallContext {
  access: Access;
  transport: "rest" | "mcp";
  /** Decoded x402 payment payload, if the caller sent one. */
  payment?: unknown;
  /** Caller-chosen nonce, which proves the response was made for this request. */
  nonce?: string;
}

export interface CallResult {
  envelope: CanonicalEnvelope;
  receiptId: string;
  settlement: SettleResponse | null;
}

const NONCE = /^0x[0-9a-f]{64}$/;

export class CanonService {
  readonly chain: ChainContext;
  readonly access: AccessControl;
  readonly checkpoints: Checkpoints;
  readonly payments: PaymentGate | null;
  readonly #scheduler: PriorityScheduler;
  readonly #quotes: ReturnType<typeof createQuoteReader>;
  readonly #http: HttpOptions;

  constructor(
    readonly config: Config,
    readonly store: Store,
    readonly signer: LocalAccount,
    readonly log: FastifyBaseLogger,
  ) {
    const { env } = config;
    this.chain = createChain(config.chain);
    this.access = new AccessControl(config, this.chain);
    this.checkpoints = new Checkpoints(config, this.chain, store, log);
    this.payments = env.X402_ENFORCE ? new PaymentGate(config, this.chain, store, log) : null;
    this.#scheduler = new PriorityScheduler({ concurrency: env.MAX_CONCURRENT_READS, queue: env.READ_QUEUE_SIZE, timeoutMs: env.READ_QUEUE_TIMEOUT_MS });
    this.#http = { ...DEFAULT_HTTP, timeoutMs: env.HTTP_TIMEOUT_MS, useEnvProxy: env.OUTBOUND_USE_ENV_PROXY };
    this.#quotes = createQuoteReader(this.chain, {
      finnhubApiKey: env.FINNHUB_API_KEY ?? null, twelveDataApiKey: env.TWELVE_DATA_API_KEY ?? null, http: this.#http, maxAgeSeconds: env.QUOTE_MAX_AGE_SECONDS,
    });
  }

  #handle(kind: EnvelopeKind, input: unknown): Promise<HandlerResult> {
    switch (kind) {
      case "normalize":
        return normalize(normalizeInput.parse(input), { http: this.#http, secUserAgent: this.config.env.SEC_USER_AGENT ?? null });
      case "stock.quote":
        return this.#quotes.read(quoteInput.parse(input));
      case "dex.liquidity":
        return readDex(this.chain, dexInput.parse(input));
      case "wallet.state":
        return readWallet(this.chain, walletInput.parse(input));
      case "tx.decode":
        return readTransaction(this.chain, txInput.parse(input));
    }
  }

  /** The path every data call takes: validate, verify payment, read, sign, settle, record. */
  async call(endpoint: Endpoint, rawInput: unknown, context: CallContext): Promise<CallResult> {
    const started = Date.now();
    // Validate first, so nobody is asked to pay for a request that cannot succeed.
    endpoint.input.parse(rawInput);
    const { nonce } = context;
    if (nonce !== undefined && !NONCE.test(nonce)) throw new CanonError("INVALID_REQUEST", "The nonce must be 0x followed by 64 lowercase hex digits");

    const units = this.access.price(this.config.prices[endpoint.kind], context.access.tier);
    const session =
      this.payments && units > 0n
        ? await this.payments.begin({ kind: endpoint.kind, description: endpoint.title, url: `${this.config.publicUrl}${context.transport === "mcp" ? "/mcp" : endpoint.path}`, units, payment: context.payment })
        : null;
    let envelope: CanonicalEnvelope;
    let claimedNonce = false;
    try {
      if (nonce !== undefined && !(claimedNonce = await this.store.claimNonce(nonce))) throw new CanonError("NONCE_REUSED", "This nonce was already used");
      const result = await this.#scheduler.run(context.access.tier, () => this.#handle(endpoint.kind, rawInput));
      envelope = await signEnvelope({ kind: endpoint.kind, chainId: this.config.chain.chainId, ttlSeconds: this.config.env.ENVELOPE_TTL_SECONDS, nonce, ...result }, this.signer);
      // Never deliver, or count as verified, anything a client's own check would reject.
      const check = await verifyCanonicalEnvelope(JSON.parse(JSON.stringify(envelope)), this.signer.address);
      if (!check.valid) throw new Error(`self-verification failed: ${check.reason}`);
    } catch (error) {
      await session?.abandon();
      if (claimedNonce) await this.store.releaseNonce(nonce as string);
      throw error;
    }

    let settlement;
    try {
      settlement = await session?.collect();
    } catch (error) {
      if (claimedNonce) await this.store.releaseNonce(nonce as string);
      throw error;
    }
    const receiptId = await this.store.recordCall(
      {
        kind: envelope.kind, transport: context.transport, payloadHash: envelope.payloadHash, nonce: envelope.nonce, signer: envelope.signer,
        signature: envelope.signature.value, issuedAt: Date.parse(envelope.issuedAt), expiresAt: Date.parse(envelope.expiresAt),
        freshness: envelope.freshness.status, latencyMs: Date.now() - started, paymentId: session?.id ?? null,
      },
      settlement?.confirmed,
    );
    return { envelope, receiptId, settlement: settlement?.response ?? null };
  }

  /** Answers three separate questions: is the envelope authentic, was it paid for, and is it anchored onchain. */
  async verify(input: unknown) {
    const { envelope, expectedSigner = this.signer.address } = verifyInput.parse(input);
    const signature: VerificationResult = await verifyCanonicalEnvelope(envelope, expectedSigner);
    const receipt = signature.checks.payloadHash ? await this.store.findReceipt({ payloadHash: envelope.payloadHash as string }) : null;
    // Compare signatures too, so a different signature over the same payload is not matched to our receipt.
    const known = receipt && receipt.call.signature === (envelope as unknown as CanonicalEnvelope).signature.value ? receipt : null;
    return {
      signature: { ...signature, expectedSigner },
      receiptId: known?.call.id ?? null,
      paymentReceipt: known ? this.#payment(known) : null,
      checkpointProof: known ? await this.checkpoints.prove(known) : null,
    };
  }

  #payment({ payment }: Receipt) {
    if (payment?.status !== "paid" || !payment.transactionHash) return { status: "not_paid" as const };
    return {
      status: "paid" as const, amount: amountFromUnits(BigInt(payment.amountUnits), 6), asset: payment.asset, payer: payment.payer, payTo: payment.payTo,
      transactionHash: payment.transactionHash, blockNumber: payment.blockNumber, explorerUrl: `${this.config.chain.explorerUrl}/tx/${payment.transactionHash}`,
    };
  }

  receiptView(receipt: Receipt) {
    const { call, checkpoint } = receipt;
    return {
      id: call.id, kind: call.kind, transport: call.transport, payloadHash: call.payloadHash, nonce: call.nonce, signer: call.signer, signature: call.signature,
      issuedAt: new Date(call.issuedAt).toISOString(), expiresAt: new Date(call.expiresAt).toISOString(), freshness: call.freshness, latencyMs: call.latencyMs,
      payment: this.#payment(receipt),
      checkpoint: checkpoint?.status === "committed" ? { id: checkpoint.onchainId, root: checkpoint.root, transactionHash: checkpoint.transactionHash } : null,
    };
  }

  async receipt(id: string) {
    const receipt = await this.store.findReceipt({ id });
    if (!receipt) throw new CanonError("NOT_FOUND", "No such receipt");
    return { ...this.receiptView(receipt), checkpointProof: await this.checkpoints.prove(receipt) };
  }

  async stats() {
    const [{ feeUnits, ...totals }, feeVault, checkpoint] = await Promise.all([
      this.store.stats(),
      this.#feeVault(),
      this.checkpoints.latest().then(
        (latest) => ({ status: this.config.env.REGISTRY_ADDRESS ? ("ok" as const) : ("not_configured" as const), latest }),
        () => ({ status: "unavailable" as const, latest: null }),
      ),
    ]);
    return { ...totals, usdgFees: amountFromUnits(feeUnits, 6), feeVault, checkpoint };
  }

  /** The vault's own books, read at one block. `collected` includes fees it has not routed yet. */
  async #feeVault() {
    const none = { address: null, collected: null, routed: null, unrouted: null };
    const address = this.config.env.X402_PAY_TO;
    if (!address) return { status: "not_configured" as const, ...none };
    try {
      await this.chain.assertChain();
      const { client } = this.chain;
      const at = { address, abi: vaultAbi, blockNumber: await rpc(client.getBlockNumber({ cacheTime: 0 })) };
      const [token, collected, routed, unrouted] = await Promise.all([
        optionalRead(client.readContract({ ...at, functionName: "feeToken" })),
        optionalRead(client.readContract({ ...at, functionName: "totalFeesCollected" })),
        optionalRead(client.readContract({ ...at, functionName: "totalRouted" })),
        optionalRead(client.readContract({ ...at, functionName: "pendingFees" })),
      ]);
      // A plain wallet can receive payments too, but keeps no books.
      if (token?.toLowerCase() !== this.config.chain.usdg.toLowerCase() || collected === null || routed === null || unrouted === null)
        return { status: "not_a_fee_vault" as const, ...none, address };
      return { status: "ok" as const, address, collected: amountFromUnits(collected, 6), routed: amountFromUnits(routed, 6), unrouted: amountFromUnits(unrouted, 6) };
    } catch {
      return { status: "unavailable" as const, ...none, address };
    }
  }

  async info() {
    const { config } = this;
    const { env, chain } = config;
    // Null means it could not be checked, which is different from "not authorized".
    const read = async <T>(address: unknown, call: () => Promise<T>): Promise<T | null> => {
      if (!address) return null;
      try {
        await this.chain.assertChain();
        return await rpc(call());
      } catch {
        return null;
      }
    };
    const client = this.chain.client;
    const [authorized, thresholds] = await Promise.all([
      read(env.REGISTRY_ADDRESS, () => client.readContract({ address: env.REGISTRY_ADDRESS as `0x${string}`, abi: registryAbi, functionName: "isSigner", args: [this.signer.address] })),
      read(env.STAKING_ADDRESS, () => client.readContract({ address: env.STAKING_ADDRESS as `0x${string}`, abi: stakingAbi, functionName: "tierThresholds" })),
    ]);
    return {
      name: "CANON", envelopeVersion: ENVELOPE_VERSION,
      signer: { address: this.signer.address, authorizedOnchain: authorized },
      signing: { canonicalization: "RFC 8785", hash: "keccak256", scheme: "EIP-712", domain: payloadDomain(chain.chainId), types: PAYLOAD_TYPES, primaryType: "CanonicalPayload" },
      chain: { id: chain.chainId, name: "Robinhood Chain", explorerUrl: chain.explorerUrl },
      payments: {
        enforced: env.X402_ENFORCE, protocol: "x402 v2", scheme: "exact (EIP-3009)", network: `eip155:${chain.chainId}`,
        asset: { address: chain.usdg, symbol: "USDG", decimals: 6 }, payTo: env.X402_PAY_TO ?? null,
        facilitator: !env.X402_ENFORCE ? null : (env.X402_FACILITATOR_URL ?? "self-hosted"),
      },
      endpoints: ENDPOINTS.map((e) => ({ kind: e.kind, method: e.method, path: e.path, tool: e.tool, price: amountFromUnits(config.prices[e.kind], 6) })),
      tiers: TIER_NAMES.map((name, tier) => ({
        tier, name, requestsPerMinute: env.TIER_RATE_LIMITS[tier], discountBps: env.TIER_DISCOUNT_BPS[tier], queuePriority: tier,
        minimumStake: tier === 0 ? "0" : (thresholds?.[tier - 1]?.toString() ?? null),
      })),
      // Rate limits and queue order are kept in memory, so they hold within one instance and not across several.
      capacity: { scope: "instance", maxConcurrentReads: env.MAX_CONCURRENT_READS, queueSize: env.READ_QUEUE_SIZE, queueTimeoutMs: env.READ_QUEUE_TIMEOUT_MS },
      contracts: { registry: env.REGISTRY_ADDRESS ?? null, staking: env.STAKING_ADDRESS ?? null },
      sources: {
        quotes: this.#quotes.configured, equitiesWithFeeds: Object.keys(chain.equities), secEdgar: Boolean(env.SEC_USER_AGENT),
        dex: { "uniswap-v2": chain.uniswapV2Factory, "uniswap-v3": chain.uniswapV3Factory, "uniswap-v4": chain.uniswapV4StateView, aero: chain.aero, ramses: chain.ramses },
      },
    };
  }
}
