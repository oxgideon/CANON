import { createHash } from "node:crypto";
import {
  type Attestation, type AttestationInput, type CanonicalEnvelope, type CanonicalPayload, type ChainContext, CanonError, type EndpointPath, type HandlerResult, type PaymentBinding, type Release, type VerificationResult, amountFromUnits, buildPayload,
  canonicalJson, createChain, createParser, createQuoteReader, dexInput, hashPayload, normalize, normalizeInput, quoteInput, randomNonce, readDex, readTransaction, readWallet,
  rpc, signAttestation, signEnvelope, optionalRead, txInput, LEGACY_VERSION, checkAttestation, checkLegacyAttestation, verifyArchived, verifyCanonicalEnvelope, walletInput, ATTESTATION_TYPES, attestationDomain, SCHEMA_VERSION, DEFAULT_HTTP,
  type HttpOptions,
} from "@canon/core";
import type { PaymentRequired, SettleResponse } from "@x402/core/types";
import type { FastifyBaseLogger } from "fastify";
import { type Hex, type LocalAccount, keccak256, stringToHex } from "viem";
import { privateKeyToAccount } from "viem/accounts";
import { z } from "zod";
import { type Access, AccessControl, TIER_NAMES } from "./access.js";
import { type Pin, chainTrust, parsePin, settingsProblem } from "./authority.js";
import { Checkpoints } from "./checkpoints.js";
import type { Config } from "./config.js";
import { registryAbi, stakingAbi, vaultAbi } from "./contracts.js";
import type { CallRow, NewCall, PaymentRow, Receipt, Store } from "./db/store.js";
import { type ErrorBody, publicError } from "./errors.js";
import { type PaymentView, view, withPayment } from "./payment-state.js";
import { type HeldPayment, type PaidRequest, PaymentGate, PaymentRequiredError, heldError, isPayer, registration } from "./payments.js";
import { type Fate, refundFate, refundNonce } from "./refunds.js";
import { Releaser, keepersAt } from "./release.js";
import { PriorityScheduler } from "./scheduler.js";
import { type Decider, PrimaryDecider, type Standing, Witness, localSigner, remoteChecker, remoteSigner } from "./witness.js";

export interface Endpoint {
  method: "GET" | "POST";
  /** Also the signed `endpoint`, over REST and MCP alike. */
  path: EndpointPath;
  tool: string;
  title: string;
  description: string;
  input: z.ZodType;
}

/** The one definition of every paid operation. REST routes, MCP tools, OpenAPI and llms.txt all come from here. */
export const ENDPOINTS: readonly Endpoint[] = [
  {
    method: "POST", path: "/v1/normalize", tool: "canon_normalize", title: "Normalize web data",
    description: "Convert a JSON, CSV, XML, RSS, Atom or SEC EDGAR document into typed records. Numbers become exact decimal strings. Provide the document inline or as a public https URL.",
    input: normalizeInput,
  },
  {
    method: "GET", path: "/v1/quote", tool: "canon_stock_quote", title: "Stock quote",
    description: "Latest US equity price from an onchain Chainlink feed or a configured market data provider. Check `basis`: a per_token price covers one Stock Token, which can differ from one share.",
    input: quoteInput,
  },
  {
    method: "GET", path: "/v1/dex/liquidity", tool: "canon_dex_liquidity", title: "DEX liquidity",
    description: "Prices and liquidity for a token against its `pair` token (USDG unless given) across Uniswap v2, v3 and v4, Aero and Ramses on Robinhood Chain, all read at one block.",
    input: dexInput,
  },
  {
    method: "GET", path: "/v1/wallet/state", tool: "canon_wallet_state", title: "Wallet state",
    description: "ETH, USDG, WETH, Stock Token and requested ERC-20 balances of an address on Robinhood Chain, all read at one block.",
    input: walletInput,
  },
  {
    method: "GET", path: "/v1/tx/decode", tool: "canon_tx_decode", title: "Decode transaction",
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
  /** Who counts as one caller: see callers.ts. */
  caller?: string;
  /** The caller is over the rate limit, so only a payment already on record is served. */
  onlyRecorded?: boolean;
  transport: "rest" | "mcp";
  /** Decoded x402 payment payload, if the caller sent one. */
  payment?: unknown;
  /** Caller-chosen nonce, which proves the response was made for this request. It is public. */
  nonce?: string;
  /** Caller-chosen secret that fetches a paid response again. It must never be stored, logged or returned. */
  retrievalNonce?: string;
}

/** A request for data as it arrived, over REST or MCP, before anything in it is checked. */
export interface DataRequest {
  endpoint: Endpoint;
  input: unknown;
  /** Undefined if there is none, and null if it cannot be read. */
  payment?: unknown;
  nonce?: string | undefined;
  retrievalNonce?: string | undefined;
}

/** The body of a 402. */
export type Refusal = PaymentRequired & { payment?: PaymentView };

export interface CallResult {
  envelope: CanonicalEnvelope;
  receiptId: string;
  settlement: SettleResponse | null;
}

/** Services that CANON asks over the internet. */
type Provider = "sec" | "finnhub" | "twelvedata";

const NONCE = /^0x[0-9a-f]{64}$/;

export class CanonService {
  readonly chain: ChainContext;
  readonly access: AccessControl;
  readonly checkpoints: Checkpoints;
  readonly payments: PaymentGate;
  /** Null without keepers, as in development. Then paid responses prove nothing to anyone. */
  readonly releaser: Releaser | null = null;
  readonly #scheduler: PriorityScheduler;
  readonly #documents: PriorityScheduler;
  readonly #providers: Record<Provider, PriorityScheduler>;
  readonly #quotes: ReturnType<typeof createQuoteReader>;
  readonly #http: HttpOptions;
  readonly #parser = createParser();
  /** Signs what nobody paid for. Whoever steals it can make no response that passes for a paid one. */
  readonly #freeSigner: LocalAccount;

  constructor(
    readonly config: Config,
    readonly store: Store,
    /** Signs paid responses. */
    readonly signer: LocalAccount,
    readonly log: FastifyBaseLogger,
  ) {
    const { env } = config;
    this.chain = createChain(config.chain);
    this.#freeSigner = env.FREE_SIGNER_PRIVATE_KEY ? privateKeyToAccount(env.FREE_SIGNER_PRIVATE_KEY) : signer;
    this.access = new AccessControl(config, this.chain);
    this.checkpoints = new Checkpoints(config, this.chain, store, log);
    const decider: Decider = env.WITNESS_DATABASE_URL ? new Witness(env.WITNESS_DATABASE_URL, store, log, env.NODE_ENV === "production", { pin: parsePin(env.OPERATOR_LIST as string) as Pin, problem: (list) => settingsProblem(config, list), trust: (list) => chainTrust(config, list),
      signer: env.HISTORY_PRIVATE_KEY ? localSigner(privateKeyToAccount(env.HISTORY_PRIVATE_KEY)) : remoteSigner(env.HISTORY_SIGNER_URL as string, env.HISTORY_SIGNER_TOKEN),
      checker: remoteChecker(env.CHECKER_URL as string, env.CHECKER_TOKEN as string) }) : new PrimaryDecider(store);
    if (env.X402_ENFORCE && !env.WITNESS_DATABASE_URL) log.warn("WITNESS_DATABASE_URL is not set: restoring the database could undo decisions about payments");
    if (env.KEEPER_URLS) {
      const checker = remoteChecker(env.CHECKER_URL as string, env.CHECKER_TOKEN as string);
      this.releaser = new Releaser({ keepers: keepersAt(env.KEEPER_URLS), pin: parsePin(env.OPERATOR_LIST as string) as Pin, signer, confirm: (request) => checker.release!(request), chain: this.chain, log, hasLegacy: () => store.hasLegacy() });
    } else if (env.X402_ENFORCE) log.warn("KEEPER_URLS is not set: no client can check the payment of a response");
    this.payments = new PaymentGate(config, this.chain, store, decider, log, this.releaser);
    this.#scheduler = new PriorityScheduler({ concurrency: env.MAX_CONCURRENT_READS, queue: env.READ_QUEUE_SIZE, timeoutMs: env.READ_QUEUE_TIMEOUT_MS });
    this.#documents = new PriorityScheduler({ concurrency: env.MAX_CONCURRENT_DOCUMENTS, perCaller: env.MAX_DOCUMENTS_PER_CALLER, queue: env.READ_QUEUE_SIZE, timeoutMs: env.READ_QUEUE_TIMEOUT_MS });
    const provider = () => new PriorityScheduler({ concurrency: env.MAX_CONCURRENT_PROVIDER_READS, perCaller: env.MAX_PROVIDER_READS_PER_CALLER, queue: env.READ_QUEUE_SIZE, timeoutMs: env.READ_QUEUE_TIMEOUT_MS });
    this.#providers = { sec: provider(), finnhub: provider(), twelvedata: provider() };
    this.#http = { ...DEFAULT_HTTP, timeoutMs: env.HTTP_TIMEOUT_MS, useEnvProxy: env.OUTBOUND_USE_ENV_PROXY };
    this.#quotes = createQuoteReader(this.chain, {
      finnhubApiKey: env.FINNHUB_API_KEY ?? null, twelveDataApiKey: env.TWELVE_DATA_API_KEY ?? null, http: this.#http, maxAgeSeconds: env.QUOTE_MAX_AGE_SECONDS,
    });
  }

  /** Whether this is the payer of `row`, asking again for exactly what it paid for. The secret alone proves that. */
  proves(row: PaymentRow, { endpoint, input, nonce, retrievalNonce }: DataRequest): boolean {
    try {
      return retrievalNonce !== undefined && isPayer(row, this.#requestHash(endpoint, input, nonce), retrievalNonce);
    } catch (error) {
      if (error instanceof CanonError || error instanceof z.ZodError) return false;
      throw error;
    }
  }

  /**
   * Turns any error about a request for data into the answer to send. If the request holds a payment, the answer says
   * what became of it, and asks for another one only if that cannot become a second charge.
   */
  async failure(error: unknown, data: DataRequest | null): Promise<{ status: number; body: ErrorBody | Refusal; required: PaymentRequired | null }> {
    const plain = publicError(error);
    // Over the limit, a request must stay cheap.
    const state = data && data.payment !== undefined ? await this.payments.stateOf(data.payment, (row) => this.proves(row, data), plain.status !== 429) : null;
    const payment = state && { payment: view(state) };
    if (error instanceof PaymentRequiredError) {
      const required = { ...error.required, error: withPayment(error.message, state) };
      if (!state || state.mayPayAgain) return { status: 402, required, body: { ...required, ...payment } };
      error = new CanonError("PAYMENT_ERROR", error.message);
    }
    const { status, body } = publicError(error);
    return { status, required: null, body: { error: { ...body.error, message: withPayment(body.error.message, state) }, ...payment } };
  }

  async close(): Promise<void> {
    await this.payments.close();
    return this.#parser.close();
  }

  /**
   * Reads the data, each source in its own queue. Websites and providers can be as slow as they like, so waiting for
   * one must use up the slots of neither the chain nor another one. No request holds two slots at once.
   */
  #handle(endpoint: EndpointPath, rawInput: unknown, { access: { tier, wallet }, caller = "unknown" }: CallContext): Promise<HandlerResult> {
    const onChain = <T>(work: () => Promise<T>) => this.#scheduler.run(tier, work);
    const outside = <T>(queue: PriorityScheduler, work: () => Promise<T>) => queue.run(tier, work, tier > 0 ? (wallet as string) : caller);
    switch (endpoint) {
      case "/v1/normalize": {
        const input = normalizeInput.parse(rawInput);
        const work = () => normalize(input, { http: this.#http, secUserAgent: this.config.env.SEC_USER_AGENT ?? null, parse: this.#parser.parse });
        if (input.content !== undefined) return onChain(work);
        return outside(input.format === "sec-edgar" ? this.#providers.sec : this.#documents, work);
      }
      case "/v1/quote":
        return this.#quotes.read(quoteInput.parse(rawInput), (source, work) => (source === "chainlink" ? onChain(work) : outside(this.#providers[source], work)));
      case "/v1/dex/liquidity":
        return onChain(() => readDex(this.chain, dexInput.parse(rawInput)));
      case "/v1/wallet/state":
        return onChain(() => readWallet(this.chain, walletInput.parse(rawInput)));
      case "/v1/tx/decode":
        return onChain(() => readTransaction(this.chain, txInput.parse(rawInput)));
    }
  }

  /** Checks a request before anyone is asked to pay for it, and gives it one identity across REST and MCP. */
  #requestHash(endpoint: Endpoint, rawInput: unknown, nonce: string | undefined): Hex {
    const input = JSON.parse(JSON.stringify(endpoint.input.parse(rawInput))) as unknown;
    if (nonce !== undefined && !NONCE.test(nonce)) throw new CanonError("INVALID_REQUEST", "The nonce must be 0x followed by 64 lowercase hex digits");
    return keccak256(stringToHex(canonicalJson({ endpoint: endpoint.path, input, nonce: nonce ?? null })));
  }

  async #read(endpoint: Endpoint, rawInput: unknown, context: CallContext): Promise<CanonicalPayload> {
    return buildPayload(endpoint.path, await this.#handle(endpoint.path, rawInput, context));
  }

  /** Never deliver, count as verified or charge for anything a client's own check would reject. */
  async #signed(payload: CanonicalPayload, nonce: string, payment: AttestationInput["payment"], issuedAt = Date.now()): Promise<CanonicalEnvelope> {
    const signer = payment ? this.signer : this.#freeSigner;
    const envelope = await signEnvelope(payload, { chainId: this.config.chain.chainId, ttlSeconds: this.config.env.ENVELOPE_TTL_SECONDS, nonce, payment, now: new Date(issuedAt) }, signer);
    const check = await checkAttestation(JSON.parse(JSON.stringify(envelope)), signer.address);
    if (!check.valid) throw new Error(`self-verification failed: ${check.reason}`);
    return envelope;
  }

  #callRecord({ schemaVersion, endpoint, isStale, attestation: a }: CanonicalEnvelope, transport: CallContext["transport"], started: number): NewCall {
    return {
      format: schemaVersion, endpoint, transport, payloadHash: a.payloadHash, nonce: a.nonce, signer: a.signer, signature: a.signature, issuedAt: Date.parse(a.issuedAt),
      expiresAt: Date.parse(a.expiresAt), isStale, latencyMs: Date.now() - started, paymentId: null,
    };
  }

  async call(endpoint: Endpoint, rawInput: unknown, context: CallContext): Promise<CallResult> {
    const started = Date.now();
    const { nonce, retrievalNonce } = context;
    const requestHash = this.#requestHash(endpoint, rawInput, nonce);
    if (nonce !== undefined && nonce === retrievalNonce) throw new CanonError("INVALID_REQUEST", "The retrieval nonce is a secret and must differ from the response nonce, which is public");
    const request: PaidRequest = {
      endpoint: endpoint.path, description: endpoint.title, url: `${this.config.publicUrl}${context.transport === "mcp" ? "/mcp" : endpoint.path}`,
      units: this.payments.enforced ? this.access.price(this.config.prices[endpoint.path], context.access.tier) : 0n,
      requestHash, payment: context.payment, retrievalNonce, onlyRecorded: context.onlyRecorded ?? false,
    };
    const held = await this.payments.open(request);
    if (held) return this.#paid(this.payments, held, request, () => this.#read(endpoint, rawInput, context), context, started);

    if (nonce !== undefined && !(await this.store.claimNonce(nonce))) throw new CanonError("NONCE_REUSED", "This nonce was already used");
    try {
      const envelope = await this.#signed(await this.#read(endpoint, rawInput, context), nonce ?? randomNonce(), null);
      return { envelope, receiptId: await this.store.recordCall(this.#callRecord(envelope, context.transport, started)), settlement: null };
    } catch (error) {
      if (nonce !== undefined) await this.store.releaseNonce(nonce);
      throw error;
    }
  }

  /**
   * A paid call: read, save the exact payload, settle, sign that payload, have the response decided on, deliver. It picks
   * up wherever an earlier attempt stopped. If a source fails, the payment stays on record: the facilitator has seen it
   * and could still submit it.
   */
  async #paid(gate: PaymentGate, held: HeldPayment, request: PaidRequest, read: () => Promise<CanonicalPayload>, context: CallContext, started: number): Promise<CallResult> {
    let { row } = held;
    const record = { transport: context.transport, started };
    const binding = gate.boundTo(held.payload);
    try {
      // The payer could never open what the keepers get. So this is finished without a response, and ends as a refund.
      if (this.releaser && !held.standing?.decision && !["signed", "void"].includes(row.status) && !this.releaser.isBound(row, binding, context.retrievalNonce))
        throw new CanonError("PAYMENT_HELD", `This payment was not made from these terms and your retrieval nonce, as they are now, so it gets no response. If it was taken, it is refunded. Send exactly the payment that you made. Authorization nonce ${row.authorizationNonce}`);
      if (held.standing?.decision) row = await this.#follow(row, held.standing, record);
      if (row.status === "claimed") row = await this.#prepare(row, read, context);
    } catch (error) {
      await held.release();
      throw error;
    }
    try {
      if (["prepared", "settling", "settled"].includes(row.status)) row = await gate.settle({ ...held, row });
      if (row.status === "settled") {
        // Reading again happens only if the charge took very long, or was made while CANON could not answer.
        if (!this.#isFresh(row)) row = await this.#prepare(row, read, context);
        row = await this.#signPaid(row, record, context.retrievalNonce);
      }
      row = await this.#release(row, binding, context.retrievalNonce);
      return await this.#deliver(gate, row, request);
    } catch (error) {
      if (error instanceof CanonError || error instanceof PaymentRequiredError) throw error;
      this.log.error({ err: error, payment: row.id }, "a paid call was interrupted");
      throw new CanonError("PAYMENT_ERROR", "The response could not be completed", { cause: error });
    } finally {
      await held.release();
    }
  }

  async #prepare(row: PaymentRow, read: () => Promise<CanonicalPayload>, context: CallContext): Promise<PaymentRow> {
    // Before the read, because the data is at least this old.
    const readAt = Date.now();
    const payload = await read();
    const responseNonce = context.nonce ?? row.responseNonce ?? randomNonce();
    // A trial signature, never saved or sent, finds a signer or format problem while it is still free to fail.
    await this.#signed(payload, responseNonce, { transactionHash: row.requestHash, authorizationNonce: row.authorizationNonce });
    const prepared = await this.store.preparePayment(row.id, { payload: canonicalJson(payload), payloadHash: hashPayload(payload), responseNonce, readAt, clientNonce: context.nonce !== undefined });
    if (!prepared) throw new CanonError("NONCE_REUSED", "This nonce was already used");
    return prepared;
  }

  /** A response expires a fixed time after its data was read. Is enough of that left for the client to use it? */
  #isFresh({ payload, readAt }: PaymentRow): boolean {
    const ttl = this.config.env.ENVELOPE_TTL_SECONDS * 1000;
    // What was read before a change of the format is read again.
    return payload !== null && readAt !== null && (JSON.parse(payload) as CanonicalPayload).schemaVersion === SCHEMA_VERSION && readAt + ttl - Date.now() >= Math.min(30_000, ttl / 2);
  }

  /**
   * Signs the saved payload, saves the result, and only then asks for the decision. Whatever was decided first stands. A
   * payment that a reorganization moves before the decision is signed for again. After it, the receipt is corrected.
   */
  async #signPaid(row: PaymentRow, record: { transport: CallContext["transport"]; started: number }, secret: string | undefined, tries = 3): Promise<PaymentRow> {
    if (!row.payload || !row.responseNonce || !row.transactionHash || !row.readAt) throw new Error("the settled payment has no saved payload");
    const payload = JSON.parse(row.payload);
    if (hashPayload(payload) !== row.payloadHash) throw new Error("the saved payload no longer matches its hash");
    const before = this.releaser && secret ? await this.releaser.recorded(row.authorizationKey, secret as Hex) : null;
    const signed = before ? (JSON.parse(before) as CanonicalEnvelope) : await this.#signed(payload, row.responseNonce, { transactionHash: row.transactionHash, authorizationNonce: row.authorizationNonce }, row.readAt);
    // The form that the keepers record as well, so that one hash names it everywhere.
    const envelope = canonicalJson(signed);
    const hash = createHash("sha256").update(envelope).digest("hex");
    await this.store.saveCandidate({ hash, paymentId: row.id, envelope, transactionHash: row.transactionHash, expiresAt: Date.parse(signed.attestation.expiresAt) });
    const now = await this.store.findPayment({ id: row.id });
    if (now?.status !== "settled" || (now.transactionHash !== row.transactionHash && !tries)) throw new Error("the payment changed while its response was being signed");
    if (now.transactionHash !== row.transactionHash) return this.#signPaid(now, record, secret, tries - 1);
    return this.#follow(row, await this.payments.decider.decide(registration(row), "response", hash, envelope), record);
  }

  /** Brings our own records in line with the decision. */
  async #follow(row: PaymentRow, standing: Standing | null, { transport, started }: { transport: CallContext["transport"]; started: number }): Promise<PaymentRow> {
    if (!standing?.decision) throw heldError(row);
    if (standing.decision === "refund") return this.store.markRefundDue(row.id);
    if (standing.decision === "void") return (await this.store.voidPayment(row.id, "it was not made before it expired or was cancelled", row.status)) ?? { ...row, status: "void", failureReason: "it expired or was cancelled" };
    const candidate = standing.contentHash ? await this.store.findCandidate(standing.contentHash) : null;
    if (!candidate) {
      this.log.error({ payment: row.id, contentHash: standing.contentHash }, "a response was decided on, and its text is not on record");
      return this.store.recordLost(row.id);
    }
    return this.store.recordSigned(row.id, candidate.envelope, this.#callRecord(JSON.parse(candidate.envelope), transport, started), candidate.transactionHash);
  }

  /** Gets the signatures of both keepers and the entry in the public register, without which no client accepts a paid response. */
  async #release(row: PaymentRow, binding: PaymentBinding | undefined, secret: string | undefined): Promise<PaymentRow> {
    if (!this.releaser || row.status !== "signed" || !row.envelope || row.paidUnits !== null || (row.retainUntil ?? 0) < Date.now()) return row;
    // Signed before there were keepers. It stays as it is, and is never signed again.
    if ((JSON.parse(row.envelope) as CanonicalEnvelope).schemaVersion !== SCHEMA_VERSION) return row;
    if (row.release && (await this.releaser.isPublic(JSON.parse(row.release) as Release))) return row;
    if (!this.releaser.isBound(row, binding, secret)) throw new CanonError("INVALID_REQUEST", "Send exactly the payment that you made, with the terms that it was made for. Its response is on record");
    return this.store.recordRelease(row.id, JSON.stringify(await this.releaser.release(row, binding as PaymentBinding, secret as Hex)), row.release);
  }

  /** Sends only what is stored, so every retry gets the same bytes. */
  async #deliver(gate: PaymentGate, row: PaymentRow, request: PaidRequest): Promise<CallResult> {
    if (row.status === "void") throw await gate.voided(row, request);
    const where = `Payment ${row.id}, authorization nonce ${row.authorizationNonce}, transaction ${row.transactionHash}`;
    if (row.status === "refund_due") throw new CanonError("REFUND_DUE", `No response was signed for this payment, and a refund is due. The operator sends refunds by hand. ${where}`);
    if (row.paidUnits !== null) throw new CanonError("PAYMENT_HELD", `This payment sent ${row.paidUnits} units instead of the ${row.amountUnits} that were agreed, so nothing is delivered for it. Ask the operator. ${where}`);
    if (row.status === "reversed") throw new CanonError("RESPONSE_EXPIRED", `This response was signed, but a chain reorganization undid its payment. ${where}`);
    if (row.status === "refunded") throw new CanonError("REFUND_DUE", `This payment was refunded in ${row.refundTransactionHash}. ${where}`);
    if (row.status !== "signed") throw new Error(`cannot deliver a payment that is ${row.status}`);
    if (row.failureReason !== null) throw new CanonError("RESPONSE_EXPIRED", `A response was decided on, and its text was lost. Ask the operator. ${where}`);
    if (!row.envelope || !row.transactionHash || (row.retainUntil ?? 0) < Date.now()) throw new CanonError("RESPONSE_EXPIRED", `This response was signed and has expired. ${where}`);
    const receipt = await this.store.findReceipt({ paymentId: row.id });
    if (!receipt) throw new Error("the signed response has no receipt");
    return {
      envelope: { ...JSON.parse(row.envelope), ...(row.release && { release: JSON.parse(row.release) }) }, receiptId: receipt.call.id,
      settlement: { success: true, payer: row.payer, transaction: row.transactionHash, network: gate.network, amount: row.amountUnits },
    };
  }

  /** Housekeeping for payments: applies the retention policy, writes off what nobody collected, resolves interrupted payments. */
  async maintain(): Promise<void> {
    await this.store.purge();
    for (const row of await this.store.overduePayments(100)) {
      try {
        const after = await this.#follow(row, await this.payments.decider.decide(registration(row), "refund", null), { transport: "rest", started: Date.now() });
        if (after.status === "refund_due") this.log.error({ payment: row.id, payer: row.payer, amountUnits: row.amountUnits, transactionHash: row.transactionHash }, "refund due: see Refunds in docs/DEPLOYMENT.md");
      } catch (err) {
        await this.store.touchPayment(row.id);
        this.log.warn({ err, payment: row.id }, "a refund could not be decided");
      }
    }
    await this.payments.reconcile();
    for (const row of await this.store.followDisproved()) this.log.error({ payment: row.id, payer: row.payer, amountUnits: row.amountUnits }, "refund due for a payment that was called void: see Refunds in docs/DEPLOYMENT.md");
    await this.#followRefunds().catch((err) => this.log.warn({ err }, "refunds could not be checked"));
    for (const receipt of await this.store.misnamedReceipts(100)) await this.#correct(receipt).catch((err) => this.log.warn({ err, payment: receipt.payment.id }, "a receipt could not be corrected"));
  }

  /** Operators record what became of a refund in a table of their own. What payers are told follows only from the chain. */
  async #followRefunds(): Promise<void> {
    const rows = await this.store.unsettledRefunds(100);
    if (!rows.length || !this.payments.decider.trustsChain()) return;
    const { id: deployment } = await this.payments.decider.identity();
    for (const { payment, refund } of rows) {
      const genuine = refund?.nonce === refundNonce(deployment, payment.authorizationKey);
      const fate: Fate = genuine ? await refundFate(this.chain, payment, refund) : { is: "other", why: "there is no record of a refund with this payment's nonce" };
      if (fate.is === "paid" && payment.status === "refund_due") await this.store.recordRefunded(payment.id, { refundTransactionHash: fate.transactionHash, refundLogIndex: fate.logIndex });
      if (fate.is !== "paid") {
        this.log.error({ payment: payment.id, fate }, "a refund is marked as paid, and the chain does not show it");
        if (payment.status === "refunded") await this.store.recordNotRefunded(payment.id);
      }
    }
  }

  /**
   * A finalized block shows that the payment of a delivered response is in another transaction than the response names.
   * Signs the same attestation for that one. It proves the payment, and is never delivered in place of the response.
   */
  async #correct({ call, payment }: { call: CallRow; payment: PaymentRow }): Promise<void> {
    // The key that signed the response is gone, so nobody could tie a correction to it.
    if (call.signer !== this.signer.address || call.format !== SCHEMA_VERSION) return;
    const seconds = (ms: number) => `${new Date(ms).toISOString().slice(0, 19)}Z`;
    const unsigned: Omit<Attestation, "signature"> = {
      chainId: this.config.chain.chainId, signer: call.signer, payloadHash: call.payloadHash, nonce: call.nonce, paymentTransactionHash: payment.transactionHash,
      paymentAuthorizationNonce: payment.authorizationNonce, issuedAt: seconds(call.issuedAt), expiresAt: seconds(call.expiresAt),
    };
    const correction = JSON.stringify(await signAttestation(call.endpoint, unsigned, this.signer));
    const hash = createHash("sha256").update(correction).digest("hex");
    const decided = await this.payments.decider.correct(payment.authorizationKey, payment.transactionHash as string, hash, { endpoint: call.endpoint, attestation: correction });
    if (decided.hash !== hash) return this.log.error({ payment: payment.id, decided }, "another correction is already on record for this payment");
    await this.store.recordCorrection(payment.id, correction);
  }

  /** Answers three separate questions: is the envelope authentic, was it paid for, and is it anchored onchain. */
  async verify(input: unknown) {
    const { envelope, expectedSigner: wanted } = verifyInput.parse(input);
    // Which of the two it has to be follows from whether it names a payment.
    const isPaid = !!(envelope as { attestation?: { paymentTransactionHash?: unknown } }).attestation?.paymentTransactionHash;
    const expectedSigner = wanted ?? (isPaid ? this.signer : this.#freeSigner).address;
    const { release: _, ...signed } = envelope;
    const isLegacy = envelope.schemaVersion === LEGACY_VERSION;
    const signature: VerificationResult = await (isLegacy ? checkLegacyAttestation(envelope, expectedSigner) : isPaid ? checkAttestation(signed, expectedSigner) : verifyCanonicalEnvelope(envelope, expectedSigner));
    // The signature covers the hash, nonce and payment, so it identifies one receipt. Two receipts can share a payload.
    const known = signature.checks.signature ? await this.store.findReceipt({ signature: (envelope as unknown as CanonicalEnvelope).attestation.signature }) : null;
    return {
      signature: { ...signature, expectedSigner },
      /** Whether it counts, by everything that a client can check. CANON's word for it is worth less than your own check. */
      standing: await this.#standing(envelope, isLegacy, isPaid, signature.valid),
      receiptId: known?.call.id ?? null,
      paymentReceipt: known ? this.#payment(known) : null,
      checkpointProof: known ? await this.checkpoints.prove(known) : null,
    };
  }

  async #standing(envelope: Record<string, unknown>, isLegacy: boolean, isPaid: boolean, isSigned: boolean): Promise<{ status: string; reason: string | null }> {
    if (isLegacy) {
      const archive = (await this.releaser?.rules().catch(() => null))?.at(-1)?.list.terms.archive as Hex | undefined;
      const text = archive ? await this.releaser!.options.keepers[0].archive(archive).catch(() => null) : null;
      return archive && text ? verifyArchived(envelope, { text, hash: archive }) : { status: "not on record", reason: "It is in the first format, whose signature alone shows nothing, and there is no archive to compare it with" };
    }
    if (!isPaid) return isSigned ? { status: "free", reason: "Nobody paid for it, as it says itself. If you paid, this is not the response to your payment" } : { status: "invalid", reason: "It is not signed as it should be" };
    if (!this.releaser) return { status: "payment not verified", reason: "This installation has no keepers, so nothing shows the payment" };
    const checked = await this.releaser.verify(envelope);
    return { status: checked.status, reason: "reason" in checked ? checked.reason : checked.expired ? "The payment is proven, and the data is too old to act on" : null };
  }

  /** What anyone needs to check a paid response: every list of the operators with its signatures, and where the keepers are. */
  async operators() {
    if (!this.releaser) throw new CanonError("NOT_FOUND", "This installation has no keepers");
    const { keepers } = this.releaser.options;
    return { keepers: this.config.env.KEEPER_URLS, lists: await keepers[0].lists().catch(() => keepers[1].lists()).catch((cause) => { throw new CanonError("UPSTREAM_UNAVAILABLE", "No keeper can be reached", { cause }); }) };
  }

  #payment({ payment }: Receipt) {
    if (payment?.status === "reversed") return { status: "reversed" as const, reason: "A chain reorganization undid this payment", transactionHash: payment.transactionHash };
    if (payment?.status !== "signed" || !payment.transactionHash) return { status: "not_paid" as const };
    return {
      /** `final`: the payment is in a finalized block, so no reorganization can undo it. */
      status: "paid" as const, final: payment.finalizedAt !== null, amount: amountFromUnits(BigInt(payment.amountUnits), 6), asset: payment.asset, payer: payment.payer, payTo: payment.payTo,
      /** Set if a reorganization moved the payment after signing: the envelope then names this transaction, which is gone. */
      signedTransactionHash: payment.signedTransactionHash,
      /** The envelope's attestation, signed again for `transactionHash` once that was final. See verifyCorrection in @canon/core. */
      correction: payment.correction ? (JSON.parse(payment.correction) as Attestation) : null,
      transactionHash: payment.transactionHash, authorizationNonce: payment.authorizationNonce, blockNumber: payment.blockNumber, explorerUrl: `${this.config.chain.explorerUrl}/tx/${payment.transactionHash}`,
    };
  }

  receiptView(receipt: Receipt) {
    const { call, checkpoint } = receipt;
    return {
      id: call.id, endpoint: call.endpoint, transport: call.transport, payloadHash: call.payloadHash, nonce: call.nonce, signer: call.signer, signature: call.signature,
      issuedAt: new Date(call.issuedAt).toISOString(), expiresAt: new Date(call.expiresAt).toISOString(), isStale: call.isStale, latencyMs: call.latencyMs,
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
      name: "CANON", schemaVersion: SCHEMA_VERSION,
      signer: { address: this.signer.address, authorizedOnchain: authorized, free: this.#freeSigner.address },
      signing: { canonicalization: "RFC 8785", hash: "keccak256", scheme: "EIP-712", domain: attestationDomain(chain.chainId), types: ATTESTATION_TYPES, primaryType: "CanonAttestation" },
      chain: { id: chain.chainId, name: "Robinhood Chain", explorerUrl: chain.explorerUrl },
      payments: {
        enforced: env.X402_ENFORCE, protocol: "x402 v2", scheme: "exact (EIP-3009)", network: `eip155:${chain.chainId}`,
        asset: { address: chain.usdg, symbol: "USDG", decimals: 6 }, payTo: env.X402_PAY_TO ?? null,
        confirmations: env.X402_CONFIRMATIONS,
        keepers: env.KEEPER_URLS ?? null, operatorList: env.OPERATOR_LIST ?? null,
        facilitator: !env.X402_ENFORCE ? null : (env.X402_FACILITATOR_URL ?? "self-hosted"),
      },
      endpoints: ENDPOINTS.map((e) => ({ method: e.method, path: e.path, tool: e.tool, price: amountFromUnits(config.prices[e.path], 6) })),
      tiers: TIER_NAMES.map((name, tier) => ({
        tier, name, requestsPerMinute: env.TIER_RATE_LIMITS[tier], discountBps: env.TIER_DISCOUNT_BPS[tier], queuePriority: tier,
        minimumStake: tier === 0 ? "0" : (thresholds?.[tier - 1]?.toString() ?? null),
      })),
      // Rate limits and queue order are kept in memory, so they hold within one instance and not across several.
      capacity: { scope: "instance", maxConcurrentReads: env.MAX_CONCURRENT_READS, maxConcurrentDocuments: env.MAX_CONCURRENT_DOCUMENTS, maxDocumentsPerCaller: env.MAX_DOCUMENTS_PER_CALLER, maxConcurrentReadsPerProvider: env.MAX_CONCURRENT_PROVIDER_READS, maxProviderReadsPerCaller: env.MAX_PROVIDER_READS_PER_CALLER, queueSize: env.READ_QUEUE_SIZE, queueTimeoutMs: env.READ_QUEUE_TIMEOUT_MS },
      contracts: { registry: env.REGISTRY_ADDRESS ?? null, staking: env.STAKING_ADDRESS ?? null },
      sources: {
        quotes: this.#quotes.configured, equitiesWithFeeds: Object.keys(chain.equities), secEdgar: Boolean(env.SEC_USER_AGENT),
        dex: { "uniswap-v2": chain.uniswapV2Factory, "uniswap-v3": chain.uniswapV3Factory, "uniswap-v4": chain.uniswapV4StateView, aero: chain.aero, ramses: chain.ramses },
      },
    };
  }
}
