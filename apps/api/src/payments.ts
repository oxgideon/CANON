import { randomUUID, timingSafeEqual } from "node:crypto";
import { type ChainContext, CanonError, type EndpointPath, amountFromUnits, matchPayment, rpc } from "@canon/core";
import { x402Facilitator } from "@x402/core/facilitator";
import { type FacilitatorClient, HTTPFacilitatorClient, x402ResourceServer } from "@x402/core/server";
import { type PaymentPayload, type PaymentRequired, type PaymentRequirements, SettleError } from "@x402/core/types";
import { toFacilitatorEvmSigner } from "@x402/evm";
import { ExactEvmScheme as ExactFacilitatorScheme } from "@x402/evm/exact/facilitator";
import { ExactEvmScheme as ExactServerScheme } from "@x402/evm/exact/server";
import type { FastifyBaseLogger } from "fastify";
import {
  type Address, type Hex, createWalletClient, domainSeparator, getAddress, http, isAddressEqual, keccak256, publicActions, stringToHex,
  zeroHash,
} from "viem";
import { privateKeyToAccount } from "viem/accounts";
import { z } from "zod";
import type { Config } from "./config.js";
import { usdgAbi } from "./contracts.js";
import { LEASE_MS, type PaymentRow, type Store, type Transfer } from "./db/store.js";

/** Thrown when a call needs payment. Carries the x402 PaymentRequired object to return to the client. */
export class PaymentRequiredError extends Error {
  constructor(readonly required: PaymentRequired) {
    super(required.error ?? "Payment required");
  }
}

export interface PaidRequest {
  endpoint: EndpointPath;
  description: string;
  url: string;
  /** Current price. A payment already on record keeps the price it was made at. */
  units: bigint;
  /** Identifies the endpoint and its exact input. */
  requestHash: Hex;
  payment: unknown;
  /** The client's secret for fetching this response again. */
  retrievalNonce: string | undefined;
}

/** A payment that this request alone is working on, until `release`. */
export interface HeldPayment {
  row: PaymentRow;
  payload: PaymentPayload;
  lease: string;
  release(): Promise<void>;
}

const FACILITATOR_TIMEOUT_MS = 30_000;
/** How long one request waits for a transfer to be confirmed. */
const CONFIRMATION_TIMEOUT_MS = 20_000;
const PAYMENT_TIMEOUT_SECONDS = 120;
/** Longer authorizations are refused, so that the fate of every payment is known within this time. */
const MAX_VALIDITY_SECONDS = 900;
const LOG_WINDOW = 9_000n;

const hash32 = /^0x[0-9a-f]{64}$/;
const same = (a: string, b: string) => a.length === b.length && timingSafeEqual(Buffer.from(a), Buffer.from(b));
const uint = z.string().regex(/^\d{1,78}$/).transform(BigInt);

const authorizationSchema = z.object({
  signature: z.string().regex(/^0x([0-9a-fA-F]{2})+$/).max(4096),
  authorization: z.object({
    from: z.string().regex(/^0x[0-9a-fA-F]{40}$/).transform((v) => getAddress(v)),
    to: z.string().regex(/^0x[0-9a-fA-F]{40}$/).transform((v) => getAddress(v)),
    value: uint,
    validBefore: uint,
    nonce: z.string().regex(/^0x[0-9a-fA-F]{64}$/).transform((v) => v.toLowerCase() as Hex),
  }),
});

const RETRY = "Retry with the same payment and retrieval nonce; it cannot be charged twice. Do not sign another payment";

type Outcome =
  | ({ status: "paid" } & Transfer)
  | { status: "void"; reason: string }
  /** Seen, but not yet deep enough. */
  | { status: "confirming" }
  /** Unspent, and can still be spent. */
  | { status: "unused" };

/** Runs settlement in this process with the operator's own gas wallet, using the official x402 facilitator code. */
function selfHostedFacilitator(config: Config, key: Hex, chain: ChainContext): FacilitatorClient {
  const wallet = createWalletClient({ account: privateKeyToAccount(key), chain: chain.client.chain, transport: http(config.chain.rpcUrl) }).extend(publicActions);
  const signer = toFacilitatorEvmSigner({
    address: wallet.account.address,
    readContract: (args) => wallet.readContract(args as never),
    verifyTypedData: (args) => wallet.verifyTypedData(args as never),
    writeContract: (args) => wallet.writeContract(args as never),
    sendTransaction: (args) => wallet.sendTransaction(args as never),
    waitForTransactionReceipt: (args) => wallet.waitForTransactionReceipt(args),
    getCode: (args) => wallet.getCode(args),
  });
  const facilitator = new x402Facilitator().register(`eip155:${config.chain.chainId}`, new ExactFacilitatorScheme(signer));
  return {
    verify: (payload, requirements) => facilitator.verify(payload, requirements),
    settle: (payload, requirements) => facilitator.settle(payload, requirements),
    getSupported: async () => facilitator.getSupported() as Awaited<ReturnType<FacilitatorClient["getSupported"]>>,
  };
}

export class PaymentGate {
  readonly network: `eip155:${number}`;
  readonly #server: x402ResourceServer;
  readonly #payTo: Address;
  #ready: Promise<void> | null = null;

  constructor(
    readonly config: Config,
    readonly chain: ChainContext,
    readonly store: Store,
    readonly log: FastifyBaseLogger,
  ) {
    const { env } = config;
    this.network = `eip155:${config.chain.chainId}`;
    this.#payTo = env.X402_PAY_TO as Address;
    const token = env.X402_FACILITATOR_TOKEN;
    const client = env.X402_FACILITATOR_PRIVATE_KEY
      ? selfHostedFacilitator(config, env.X402_FACILITATOR_PRIVATE_KEY, chain)
      : new HTTPFacilitatorClient({
          url: env.X402_FACILITATOR_URL as string,
          timeoutMs: FACILITATOR_TIMEOUT_MS,
          ...(token && {
            createAuthHeaders: async () => {
              const headers = { authorization: `Bearer ${token}` };
              return { verify: headers, settle: headers, supported: headers };
            },
          }),
        });
    this.#server = new x402ResourceServer(client).register(this.network, new ExactServerScheme());
  }

  /** Proves, rather than assumes, that this token and facilitator can take payments on this chain. */
  ready(): Promise<void> {
    this.#ready ??= this.#preflight();
    this.#ready.catch(() => (this.#ready = null));
    return this.#ready;
  }

  async #preflight(): Promise<void> {
    const { env, chain } = this.config;
    await this.chain.assertChain();
    const read = this.chain.client.readContract;
    const expected = domainSeparator({
      domain: { name: env.X402_ASSET_NAME, version: env.X402_ASSET_VERSION, chainId: chain.chainId, verifyingContract: chain.usdg },
    });
    const [actual] = await rpc(
      Promise.all([
        read({ address: chain.usdg, abi: usdgAbi, functionName: "DOMAIN_SEPARATOR" }),
        // Reverts if the token has no EIP-3009 support.
        read({ address: chain.usdg, abi: usdgAbi, functionName: "authorizationState", args: [chain.usdg, zeroHash] }),
      ]),
    );
    if (actual !== expected) throw new CanonError("PAYMENT_ERROR", "USDG signing domain does not match X402_ASSET_NAME and X402_ASSET_VERSION");
    try {
      await this.#server.initialize();
      await this.#requirements(1n, this.#payTo);
    } catch (error) {
      throw new CanonError("UPSTREAM_UNAVAILABLE", `The x402 facilitator is unreachable or does not support exact payments on ${this.network}`, { cause: error });
    }
  }

  #requirements(units: bigint, payTo: string): Promise<PaymentRequirements[]> {
    return this.#server.buildPaymentRequirements({
      scheme: "exact",
      network: this.network,
      payTo,
      price: {
        amount: units.toString(),
        asset: this.config.chain.usdg,
        extra: { name: this.config.env.X402_ASSET_NAME, version: this.config.env.X402_ASSET_VERSION },
      },
      maxTimeoutSeconds: PAYMENT_TIMEOUT_SECONDS,
    });
  }

  async #demand(input: Pick<PaidRequest, "units" | "url" | "description">, error: string): Promise<PaymentRequiredError> {
    await this.ready();
    const accepts = await this.#requirements(input.units, this.#payTo);
    return new PaymentRequiredError(
      await this.#server.createPaymentRequiredResponse(accepts, { url: input.url, description: input.description, mimeType: "application/json" }, error),
    );
  }

  /**
   * Finds or starts the payment for a request. A payment already on record is recognized before anything else, prices
   * included, so a retry always reaches its own response. Null if the call is free.
   */
  async open(input: PaidRequest): Promise<HeldPayment | null> {
    if (input.payment === undefined) {
      if (input.units === 0n) return null;
      throw await this.#demand(input, `This call costs ${amountFromUnits(input.units, 6).decimal} USDG. Send a secret retrieval nonce of your own with the payment (X-Canon-Retrieval-Nonce over REST, _meta["canon/retrieval-nonce"] over MCP)`);
    }
    const payload = input.payment as PaymentPayload;
    const parsed = authorizationSchema.safeParse(payload?.payload);
    if (payload?.x402Version !== 2 || !parsed.success) throw await this.#demand(input, "Expected an x402 v2 exact payment with an EIP-3009 authorization");
    const { signature, authorization } = parsed.data;
    const { from: payer, nonce } = authorization;
    const { retrievalNonce } = input;
    if (retrievalNonce === undefined || !hash32.test(retrievalNonce) || retrievalNonce === zeroHash || retrievalNonce === nonce)
      throw new CanonError("INVALID_REQUEST", "A paid request needs your own random retrieval nonce (0x and 64 lowercase hex digits, different from the payment nonce). It was not charged");

    const authorizationKey = `${this.network}:${this.config.chain.usdg}:${payer}:${nonce}`.toLowerCase();
    const signatureHash = keccak256(stringToHex(signature.toLowerCase()));
    // One hash over all three, so a match proves them together and a mismatch does not say which part was wrong.
    const retrievalHash = keccak256(stringToHex(`CANON retrieval\n${authorizationKey}\n${input.requestHash}\n${retrievalNonce}`));
    const lease = randomUUID();

    let row = await this.store.findPayment({ authorizationKey });
    if (!row) {
      if (input.units === 0n) return null;
      const refuse = (reason: string) => this.#demand(input, reason);
      await this.ready();
      const requirements = this.#server.findMatchingRequirements(await this.#requirements(input.units, this.#payTo), payload);
      if (!requirements || !isAddressEqual(authorization.to, this.#payTo) || authorization.value !== input.units) throw await refuse("The payment does not match the current terms");
      if (authorization.validBefore > BigInt(Math.floor(Date.now() / 1000) + MAX_VALIDITY_SECONDS)) throw await refuse(`The authorization must expire within ${MAX_VALIDITY_SECONDS} seconds`);
      const head = await rpc(this.chain.client.getBlockNumber({ cacheTime: 0 }));
      const created = await this.store.claimPayment(
        {
          payer, authorizationNonce: nonce, authorizationKey, signatureHash, requestHash: input.requestHash, retrievalHash,
          endpoint: input.endpoint, network: requirements.network, asset: requirements.asset, payTo: requirements.payTo, amountUnits: requirements.amount,
          validBefore: Number(authorization.validBefore),
          // A margin, because another RPC node may be a few blocks behind this one.
          claimedAtBlock: (head > 100n ? head - 100n : 0n).toString(),
        },
        lease,
      );
      if (created) return this.#verified(this.#hold(created, payload, lease), input);
      row = await this.store.findPayment({ authorizationKey });
      if (!row) throw new CanonError("PAYMENT_IN_PROGRESS", "This payment is being processed; retry shortly");
    }

    // The payer, nonce and signature are public once settled. Only the retrieval nonce proves who is asking.
    const matches = [same(row.signatureHash, signatureHash), same(row.retrievalHash, retrievalHash)];
    if (matches.includes(false)) throw new CanonError("PAYMENT_MISMATCH", "This payment was made for a different request or with a different retrieval nonce");
    if (!["claimed", "prepared", "settling", "settled"].includes(row.status)) return { row, payload, lease, release: async () => {} };
    const held = await this.store.lease(row.id, lease);
    if (!held) throw new CanonError("PAYMENT_IN_PROGRESS", "This payment is being processed; retry shortly with the same payment");
    const session = this.#hold(held, payload, lease);
    return held.status === "claimed" ? this.#verified(session, input) : session;
  }

  /** Renews the lease while the request runs, so only a crash lets it lapse. */
  #hold(row: PaymentRow, payload: PaymentPayload, lease: string): HeldPayment {
    const heartbeat = setInterval(() => this.store.lease(row.id, lease).catch((err) => this.log.warn({ err }, "could not renew a payment lease")), LEASE_MS / 3);
    heartbeat.unref();
    return {
      row, payload, lease,
      release: async () => {
        clearInterval(heartbeat);
        await this.store.unlease(row.id, lease).catch((err) => this.log.warn({ err }, "could not release a payment lease"));
      },
    };
  }

  /** Has the facilitator check the signature and balance. Nothing has been charged at this point. */
  async #verified(held: HeldPayment, input: PaidRequest): Promise<HeldPayment> {
    const { row, payload } = held;
    let reason: string | undefined;
    let failure: unknown;
    try {
      await this.ready();
      const [requirements] = await this.#requirements(BigInt(row.amountUnits), row.payTo);
      const result = await this.#server.verifyPayment(payload, requirements as PaymentRequirements);
      if (!result.isValid || !result.payer || !isAddressEqual(result.payer as Address, row.payer as Address)) reason = result.invalidReason ?? "invalid payment";
    } catch (error) {
      failure = error;
    }
    if (!failure && !reason) return held;
    await this.abandon(held);
    if (reason) throw await this.#demand(input, `Payment verification failed: ${reason}`);
    this.log.warn({ err: failure }, "facilitator verify failed");
    throw new CanonError("UPSTREAM_UNAVAILABLE", "The x402 facilitator could not verify the payment; it was not charged", { cause: failure });
  }

  /** For when no response could be produced. The payer is not charged and can use the authorization again. */
  async abandon(held: HeldPayment): Promise<void> {
    await this.store.releasePayment(held.row.id, held.lease);
    await held.release();
  }

  /** The error for a payment that will never happen. This is the only case in which signing a new one is right. */
  async voided(row: PaymentRow, input: PaidRequest): Promise<PaymentRequiredError> {
    return this.#demand({ ...input, units: input.units || BigInt(row.amountUnits) }, `This payment was not taken: ${row.failureReason}. Sign a new one`);
  }

  /**
   * Collects a prepared payment and proves onchain that it arrived. Submitting the same authorization again is safe,
   * because the token accepts it once. Returns the row as settled, signed or void, and throws while that is unknown.
   */
  async settle({ row: held, payload }: HeldPayment): Promise<PaymentRow> {
    let row = held;
    let reason = "";
    let outcome: Outcome = { status: "unused" };
    try {
      // An earlier attempt may have moved the money. The chain says so before anything is sent again.
      if (row.status === "settling") outcome = await this.#wait(row, null);
      else row = await this.store.markSettling(row.id);
      if (outcome.status === "unused") {
        let hint: Hex | null = null;
        try {
          await this.ready();
          const [requirements] = await this.#requirements(BigInt(row.amountUnits), row.payTo);
          const result = await this.#server.settlePayment(payload, requirements as PaymentRequirements);
          if (result.success && /^0x[0-9a-fA-F]{64}$/.test(result.transaction)) hint = result.transaction as Hex;
          else reason = result.errorReason ?? "";
        } catch (error) {
          if (error instanceof SettleError) reason = error.errorReason ?? "";
          this.log.warn({ err: error, payment: row.id }, "facilitator settle failed");
        }
        // The facilitator's word is not enough in either direction. The chain decides.
        outcome = await this.#wait(row, hint);
      }
    } catch (error) {
      if (!(error instanceof CanonError)) throw error;
      throw new CanonError("PAYMENT_ERROR", `Settlement could not be confirmed onchain yet. ${RETRY}.`, { cause: error });
    }
    const resolved = await this.#apply(row, outcome);
    if (resolved) return resolved;
    if (outcome.status === "confirming") throw new CanonError("PAYMENT_ERROR", `The payment is waiting for confirmations. ${RETRY}.`);
    throw new CanonError("PAYMENT_ERROR", `The payment has not settled${reason && ` (${reason})`}. ${RETRY} before ${new Date(row.validBefore * 1000).toISOString()}.`);
  }

  async #apply(row: PaymentRow, outcome: Outcome): Promise<PaymentRow | null> {
    if (outcome.status === "void") {
      this.log.info({ payment: row.id, reason: outcome.reason }, "payment is void");
      return this.store.voidPayment(row.id, outcome.reason);
    }
    if (outcome.status !== "paid") return null;
    const { status: _, ...transfer } = outcome;
    return this.store.markSettled(row.id, transfer);
  }

  /** Observes until the outcome is final or time runs out. `hint` is the transaction the facilitator named, if any. */
  async #wait(row: PaymentRow, hint: Hex | null): Promise<Outcome> {
    const deadline = Date.now() + CONFIRMATION_TIMEOUT_MS;
    for (;;) {
      const outcome = await this.#observe(row);
      if (outcome.status === "paid" || outcome.status === "void" || Date.now() > deadline) return outcome;
      // Unspent although the named transaction is mined means that it was some other transaction.
      if (outcome.status === "unused" && !(hint && (await this.#isPending(hint)))) return outcome;
      await new Promise((resolve) => setTimeout(resolve, 250));
    }
  }

  async #isPending(hash: Hex): Promise<boolean> {
    const missing = (error: unknown) => {
      if ((error as Error).name === "TransactionReceiptNotFoundError") return null;
      throw error;
    };
    return (await rpc(this.chain.client.getTransactionReceipt({ hash }).catch(missing))) === null;
  }

  /**
   * What the chain says about an authorization, read at the required depth. Sends nothing. A payment counts only if
   * the transfer made by this exact authorization has the agreed payer, recipient and amount.
   */
  async #observe(row: PaymentRow): Promise<Outcome> {
    const { client } = this.chain;
    await this.chain.assertChain();
    const [address, authorizer, nonce] = [row.asset as Address, row.payer as Address, row.authorizationNonce as Hex];
    const head = await rpc(client.getBlockNumber({ cacheTime: 0 }));
    const margin = BigInt(this.config.env.X402_CONFIRMATIONS - 1);
    const depth = head > margin ? head - margin : 0n;
    const spentAt = (blockNumber: bigint) => rpc(client.readContract({ address, abi: usdgAbi, functionName: "authorizationState", args: [authorizer, nonce], blockNumber }));
    const [spent, spentNow, block] = await Promise.all([spentAt(depth), spentAt(head), rpc(client.getBlock({ blockNumber: depth }))]);
    if (!spent) {
      if (spentNow) return { status: "confirming" };
      // Block times only increase, so from here on the token refuses it.
      return block.timestamp >= BigInt(row.validBefore) ? { status: "void", reason: "the authorization expired unused" } : { status: "unused" };
    }
    for (let from = BigInt(row.claimedAtBlock); from <= depth; from += LOG_WINDOW) {
      const to = from + LOG_WINDOW - 1n;
      const range = { address, abi: usdgAbi, args: { authorizer, nonce }, fromBlock: from, toBlock: to < depth ? to : depth } as const;
      const [[used], [cancelled]] = await rpc(
        Promise.all([client.getContractEvents({ ...range, eventName: "AuthorizationUsed" }), client.getContractEvents({ ...range, eventName: "AuthorizationCanceled" })]),
      );
      if (cancelled) return { status: "void", reason: "the payer cancelled the authorization" };
      if (!used) continue;
      const receipt = await rpc(client.getTransactionReceipt({ hash: used.transactionHash }));
      const match = matchPayment(receipt.logs, { asset: address, payer: authorizer, payTo: row.payTo as Address, amount: BigInt(row.amountUnits), authorizationNonce: nonce });
      if (match) return { status: "paid", transactionHash: receipt.transactionHash, transferLogIndex: match.logIndex, blockNumber: receipt.blockNumber.toString() };
      return { status: "void", reason: `the payer's nonce was spent on something else, in ${receipt.transactionHash}` };
    }
    // Spent, but the event is not visible yet, for example on a lagging RPC node.
    return { status: "confirming" };
  }

  /** Settles the books of interrupted payments by watching the chain. Never submits a payment. */
  async reconcile(): Promise<void> {
    for (const { id } of await this.store.unresolvedPayments(50)) {
      const lease = randomUUID();
      const row = await this.store.lease(id, lease);
      if (!row) continue;
      try {
        if (row.status === "prepared" || row.status === "settling") await this.#apply(row, await this.#observe(row));
      } catch (err) {
        this.log.warn({ err, payment: id }, "could not check an unresolved payment");
      } finally {
        await this.store.unlease(id, lease);
      }
    }
  }
}
