import { randomUUID, timingSafeEqual } from "node:crypto";
import { type ChainContext, CanonError, createChain, type EndpointPath, PAYMENT_SCHEME, type PaymentBinding, TRANSFER_WITH_AUTHORIZATION, amountFromUnits, authorizedTransfers, matchPayment, paymentNonce, rpc } from "@canon/core";
import { HTTPFacilitatorClient, x402ResourceServer } from "@x402/core/server";
import { type PaymentPayload, type PaymentRequired, type PaymentRequirements, SettleError } from "@x402/core/types";
import { ExactEvmScheme as ExactServerScheme } from "@x402/evm/exact/server";
import type { FastifyBaseLogger } from "fastify";
import { type Address, type Block, type Hex, domainSeparator, getAddress, isAddressEqual, keccak256, recoverTypedDataAddress, stringToHex, zeroAddress, zeroHash } from "viem";
import { z } from "zod";
import type { Config } from "./config.js";
import { usdgAbi } from "./contracts.js";
import { LEASE_MS, type PaymentRow, type Store, type Transfer } from "./db/store.js";
import { selfHostedFacilitator } from "./facilitator.js";
import type { GasSender } from "./gas.js";
import { proveTaken } from "./late.js";
import type { PaymentState } from "./payment-state.js";
import { type Decider, PAYMENT_TIMEOUT_SECONDS, type Registration, type Standing } from "./witness.js";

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
  /** Serve only a payment that is already on record. */
  onlyRecorded: boolean;
}

/** A payment that this request alone is working on, until `release`. */
export interface HeldPayment {
  row: PaymentRow;
  payload: PaymentPayload;
  lease: string;
  /** What was decided about it before, if anything. */
  standing: Standing | null;
  release(): Promise<void>;
}

const FACILITATOR_TIMEOUT_MS = 30_000;
/** How long one request waits for a transfer to be confirmed. */
const CONFIRMATION_TIMEOUT_MS = 20_000;
/** Longer authorizations are refused, so that the fate of every payment is known within this time. */
const MAX_VALIDITY_SECONDS = 900;
const LOG_WINDOW = 9_000n;
/** How far back to look for a payment that was taken before CANON first saw it. About 3.5 hours at 0.12 seconds a block. */
const MAX_LOOKBACK = 12n * LOG_WINDOW;
/** How many payments one payer can have open without holding enough USDG for all of them. */
const MAX_UNCOVERED = 10;

const hash32 = /^0x[0-9a-f]{64}$/;
const same = (a: string, b: string) => a.length === b.length && timingSafeEqual(Buffer.from(a), Buffer.from(b));
const isOpen = ({ status }: PaymentRow) => ["claimed", "prepared", "settling", "settled"].includes(status);
const hashSignature = (signature: string) => keccak256(stringToHex(signature.toLowerCase()));
/** One hash over all three, so a match proves them together and a mismatch does not say which part was wrong. */
const hashRetrieval = (authorizationKey: string, requestHash: Hex, secret: string) => keccak256(stringToHex(`CANON retrieval\n${authorizationKey}\n${requestHash}\n${secret}`));
/** Whether whoever sent this secret made the payment, and for this very request. */
export const isPayer = (row: PaymentRow, requestHash: Hex, secret: string) => same(row.retrievalHash, hashRetrieval(row.authorizationKey, requestHash, secret));
const uint = z.string().regex(/^\d{1,78}$/).transform(BigInt);

const authorizationSchema = z.object({
  signature: z.string().regex(/^0x([0-9a-fA-F]{2})+$/).max(4096),
  authorization: z.object({
    from: z.string().regex(/^0x[0-9a-fA-F]{40}$/).transform((v) => getAddress(v)),
    to: z.string().regex(/^0x[0-9a-fA-F]{40}$/).transform((v) => getAddress(v)),
    value: uint,
    validAfter: uint,
    validBefore: uint,
    nonce: z.string().regex(/^0x[0-9a-fA-F]{64}$/).transform((v) => v.toLowerCase() as Hex),
  }),
});

/** How long an error waits for the chain to say what became of the payment. */
const STATE_TIMEOUT_MS = 3_000;

export const registration = (row: PaymentRow): Registration => ({ key: row.authorizationKey, validBefore: row.validBefore, payer: row.payer, asset: row.asset, payTo: row.payTo, amountUnits: row.amountUnits });
export const heldError = (row: Pick<PaymentRow, "authorizationNonce">) =>
  new CanonError("PAYMENT_HELD", `This payment waits for the operator, who has to make sure that nothing was decided about it before a restart. The operator can look it up by its authorization nonce, ${row.authorizationNonce}`);

const otherAmount = ({ amountUnits }: PaymentRow, paidUnits: string) => `The authorization was used to send CANON ${paidUnits} units instead of the ${amountUnits} that were agreed, so there is no response for it, and the operator has to look at it`;

type Outcome =
  | ({ status: "paid" } & Transfer)
  /** Decided by a finalized block. */
  | { status: "void"; reason: string }
  /** The authorization sent CANON something else than was agreed, and a finalized block has it. So money came in. */
  | ({ status: "otherwise"; reason: string; paidUnits: string } & Transfer)
  /** It looks as if it will be void, but the block that says so could still be replaced. */
  | { status: "doomed"; reason: string }
  /** Seen, but not yet deep enough. */
  | { status: "confirming" }
  /** Unspent, and can still be spent. */
  | { status: "unused" };

type Finalized = Pick<Block, "timestamp"> & { number: bigint };
/** Open payments looked at together, and at most in one round. */
const [RECONCILE_WIDTH, RECONCILE_BATCH, RECONCILE_ROUNDS] = [10, 100, 10];

export class PaymentGate {
  readonly network: `eip155:${number}`;
  readonly #server: x402ResourceServer;
  /** False if data is free now. Payments already on record are still finished, but no charge is submitted any more. */
  readonly enforced: boolean;
  readonly #payTo: Address;
  /** Set if CANON settles with its own gas wallet. */
  readonly #sender: GasSender | null;
  /** Another provider, to check what the first says before a payment is registered late. */
  readonly #second: ChainContext | null;
  #ready: Promise<void> | null = null;

  constructor(
    readonly config: Config,
    readonly chain: ChainContext,
    readonly store: Store,
    readonly decider: Decider,
    readonly log: FastifyBaseLogger,
  ) {
    const { env } = config;
    this.#second = env.RPC_URL_SECOND ? createChain({ ...config.chain, rpcUrl: env.RPC_URL_SECOND }) : null;
    this.network = `eip155:${config.chain.chainId}`;
    this.#payTo = env.X402_PAY_TO as Address;
    const token = env.X402_FACILITATOR_TOKEN;
    this.enforced = env.X402_ENFORCE;
    const own = this.enforced && env.X402_FACILITATOR_PRIVATE_KEY ? selfHostedFacilitator(config, env.X402_FACILITATOR_PRIVATE_KEY, chain, store, log) : null;
    this.#sender = own?.sender ?? null;
    const client = own
      ? own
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

  async close(): Promise<void> {
    await this.#sender?.close();
    await this.decider.close();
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
        // Without finalized blocks no payment could ever be written off.
        this.#finalized(),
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

  /** What a payment has to name to be taken here. */
  async #binding(): Promise<PaymentBinding> {
    const { id, epoch } = await this.decider.identity();
    return { scheme: PAYMENT_SCHEME, api: this.config.publicUrl, deployment: id, epoch };
  }

  async #requirements(units: bigint, payTo: string): Promise<PaymentRequirements[]> {
    const canon = await this.#binding();
    return this.#server.buildPaymentRequirements({
      scheme: "exact",
      network: this.network,
      payTo,
      price: {
        amount: units.toString(),
        asset: this.config.chain.usdg,
        extra: { name: this.config.env.X402_ASSET_NAME, version: this.config.env.X402_ASSET_VERSION, canon },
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

  #key = (payer: string, nonce: string) => `${this.network}:${this.config.chain.usdg}:${payer}:${nonce}`.toLowerCase();

  /** Identifies the authorization in an x402 payment, and its signature. Null if there is none. */
  #identify(payment: unknown): { key: string; signatureHash: Hex } | null {
    const parsed = authorizationSchema.safeParse((payment as PaymentPayload | undefined)?.payload);
    return parsed.success ? { key: this.#key(parsed.data.authorization.from, parsed.data.authorization.nonce), signatureHash: hashSignature(parsed.data.signature) } : null;
  }

  /** The payment on record that this request holds, if there is still something to do or to collect. Proves nothing yet. */
  async collectable(payment: unknown): Promise<PaymentRow | null> {
    const id = this.#identify(payment);
    const row = id && (await this.store.findPayment({ authorizationKey: id.key }));
    if (!row || !same(row.signatureHash, id.signatureHash)) return null;
    return isOpen(row) || (row.status === "signed" && (row.retainUntil ?? 0) >= Date.now()) ? row : null;
  }

  /**
   * Finds or starts the payment for a request. A payment already on record is recognized before anything else, prices
   * included, so a retry always reaches its own response. Null if the call is free.
   */
  async open(input: PaidRequest): Promise<HeldPayment | null> {
    if (input.payment === undefined) {
      if (input.units === 0n) return null;
      throw await this.#demand(input, `This call costs ${amountFromUnits(input.units, 6).decimal} USDG. The payment nonce must be made from a secret retrieval nonce of your own, which you send with the payment. createCanonPayment in @canon/core does this; see ${this.config.publicUrl}/llms.txt`);
    }
    if (!this.enforced && !input.onlyRecorded && !(await this.store.findPayment({ authorizationKey: this.#identify(input.payment)?.key ?? "" }))) return null;
    const payload = input.payment as PaymentPayload;
    const parsed = authorizationSchema.safeParse(payload?.payload);
    // Not a request for another payment, because this could be a damaged copy of one that was taken.
    if (!parsed.success) throw new CanonError("INVALID_REQUEST", "Expected an x402 v2 exact payment with an EIP-3009 authorization");
    const { signature, authorization } = parsed.data;
    const { from: payer, nonce } = authorization;
    if (payload.x402Version !== 2) {
      const reason = "Expected an x402 v2 payment";
      throw (await this.store.findPayment({ authorizationKey: this.#key(payer, nonce) })) ? new CanonError("INVALID_REQUEST", reason) : await this.#demand(input, reason);
    }
    const { retrievalNonce } = input;
    if (retrievalNonce === undefined || !hash32.test(retrievalNonce) || retrievalNonce === zeroHash || retrievalNonce === nonce)
      throw new CanonError("INVALID_REQUEST", "A paid request needs your own random retrieval nonce (0x and 64 lowercase hex digits, different from the payment nonce)");

    const authorizationKey = this.#key(payer, nonce);
    const signatureHash = hashSignature(signature);
    const retrievalHash = hashRetrieval(authorizationKey, input.requestHash, retrievalNonce);
    const lease = randomUUID();

    let row = await this.store.findPayment({ authorizationKey });
    if (!row) {
      if (input.onlyRecorded) throw new CanonError("RATE_LIMITED", "Too many requests from this address. Only payments already on record are served; retry in a minute");
      if (input.units === 0n) return null;
      const refuse = (reason: string) => this.#demand(input, reason);
      await this.ready();
      if (!isAddressEqual(authorization.to, this.#payTo)) throw await refuse("The payment does not match the current terms");
      if (!(await this.#genuine(signature as Hex, authorization))) throw await refuse("The payment signature is not valid");
      const binding = await this.#binding();
      const requirements = this.#server.findMatchingRequirements(await this.#requirements(input.units, this.#payTo), payload);
      const bound = paymentNonce(binding, retrievalNonce) === nonce;
      if (!bound || !requirements || authorization.value !== input.units) {
        // It was taken, by another deployment or by this one before it lost its records. Asking for another payment
        // would be wrong, and so would serving it.
        if (await this.#isSpent({ asset: this.config.chain.usdg, payer, authorizationNonce: nonce })) {
          this.log.warn({ payer, authorizationNonce: nonce }, "someone presented a payment that was taken but is not on record here");
          throw new CanonError("PAYMENT_HELD", `This payment was already used or cancelled, but it is not on record here for this request. If it was yours, ask the operator to look into authorization nonce ${nonce}`);
        }
        throw await refuse(bound ? "The payment does not match the current terms" : "The payment nonce was not made from these terms and your retrieval nonce");
      }
      if (authorization.validBefore > BigInt(Math.floor(Date.now() / 1000) + MAX_VALIDITY_SECONDS)) throw await refuse(`The authorization must expire within ${MAX_VALIDITY_SECONDS} seconds`);
      // A payment is kept until the chain has decided it, so one that cannot be taken now is not accepted at all. No
      // facilitator has seen it yet. One that was taken already has to be looked into, whatever is left in the wallet.
      const [head, balance, spent] = await Promise.all([rpc(this.chain.client.getBlockNumber({ cacheTime: 0 })), this.#balance(payer), this.#isSpent({ asset: this.config.chain.usdg, payer, authorizationNonce: nonce })]);
      if (!spent && authorization.validBefore <= BigInt(Math.floor(Date.now() / 1000))) throw await refuse("The authorization has expired");
      if (!spent && balance < authorization.value) throw await refuse("The payer does not hold enough USDG");
      const from = spent ? await this.#spentIn(payer, nonce, head) : head;
      if (from === null) throw new CanonError("PAYMENT_HELD", `This payment was used or cancelled too long ago to be served now. Ask the operator to look into authorization nonce ${nonce}`);
      const created = await this.store.claimPayment(
        {
          payer, authorizationNonce: nonce, authorizationKey, signatureHash, requestHash: input.requestHash, retrievalHash,
          endpoint: input.endpoint, network: requirements.network, asset: requirements.asset, payTo: requirements.payTo, amountUnits: requirements.amount,
          validBefore: Number(authorization.validBefore),
          // A margin, because another RPC node may be a few blocks behind this one.
          claimedAtBlock: (from > 100n ? from - 100n : 0n).toString(),
        },
        lease,
      );
      if (created && !spent) {
        const open = await this.store.openPayments(created);
        if (open.count > MAX_UNCOVERED && open.units > balance) {
          await this.store.withdrawClaim(created.id, lease);
          throw await refuse("Too many payments by this payer are still open for the USDG it holds");
        }
      }
      if (created) return this.#admitted(this.#hold(created, payload, lease), false, true);
      row = await this.store.findPayment({ authorizationKey });
      if (!row) throw new CanonError("PAYMENT_IN_PROGRESS", "This payment is being processed; retry shortly");
    }

    // The payer, nonce and signature are public once settled. Only the retrieval nonce proves who is asking.
    const matches = [same(row.signatureHash, signatureHash), same(row.retrievalHash, retrievalHash)];
    if (matches.includes(false)) throw new CanonError("PAYMENT_MISMATCH", "This payment was made for a different request or with a different retrieval nonce");
    if (!isOpen(row)) return { row, payload, lease, standing: null, release: async () => {} };
    const held = await this.store.lease(row.id, lease);
    if (!held) throw new CanonError("PAYMENT_IN_PROGRESS", "This payment is being processed; retry shortly with the same payment");
    const session = this.#hold(held, payload, lease);
    const isBound = await this.#binding().then((binding) => paymentNonce(binding, retrievalNonce) === nonce).catch(async (error) => {
      await session.release();
      throw error;
    });
    return this.#admitted(session, true, isBound);
  }

  /** Has the payment registered before any facilitator sees it, and stops here if operators have to look at it. */
  async #admitted(session: HeldPayment, seenBefore: boolean, isBound: boolean): Promise<HeldPayment> {
    const { row } = session;
    try {
      session.standing = (await this.decider.register(registration(row), isBound)) ?? (await this.#registerLate(row));
    } catch (error) {
      if (!seenBefore && error instanceof CanonError && error.code === "PAYMENT_MISMATCH") await this.store.withdrawClaim(row.id, session.lease);
      await session.release();
      throw error;
    }
    if (!session.standing) {
      await session.release();
      // CANON stopped just after it first saw this payment. No facilitator was shown it, so it is very likely to expire,
      // but whoever holds it can still submit it. Once that is final, it is registered late.
      throw new CanonError("PAYMENT_HELD", `CANON stopped before this payment was registered, so it cannot be processed now. If it is taken, the operator can look it up by its authorization nonce, ${row.authorizationNonce}`);
    }
    if (session.standing.held) {
      await session.release();
      throw heldError(row);
    }
    if (row.status !== "claimed" || session.standing.decision) return session;
    if (!this.enforced) {
      const spent = await this.#isSpent(row).catch(async (error) => {
        await session.release();
        throw error;
      });
      if (spent) return session;
      await session.release();
      throw this.#notCollecting(row);
    }
    return this.#verified(session, seenBefore);
  }

  /**
   * For a payment that CANON claimed and then never registered, because it stopped in between. If two providers prove that
   * it was taken, the witness gets a record of it, which operators have to release. Null if there is no such proof now.
   */
  async #registerLate(row: PaymentRow): Promise<Standing | null> {
    const about = { payment: row.id, authorizationNonce: row.authorizationNonce };
    const alert = (why: string) => this.log.error({ ...about, why }, `a payment is not registered, and cannot be now: ${why}. See Late registration in docs/DEPLOYMENT.md`);
    if (!this.#second) {
      if (row.status === "settled" || (await this.#isSpent(row))) alert("it was taken or cancelled, and RPC_URL_SECOND is not set, so nothing can prove which");
      return null;
    }
    const proof = await proveTaken([this.chain, this.#second], row);
    if (proof.status === "unclear" || (row.status === "settled" && proof.status !== "proven")) alert(proof.status === "waiting" ? "it settled, and no finalized block has it yet" : proof.why);
    if (proof.status !== "proven") return null;
    const { transactionHash, logIndex, blockNumber } = proof.evidence;
    if (row.finalizedAt !== null && row.transactionHash !== transactionHash) {
      alert("our own record names another transaction than the chain");
      return null;
    }
    const standing = await this.decider.registerLate(registration(row), proof.evidence);
    this.log.error({ ...about, transactionHash }, "a payment was taken that the witness did not know. It is on record now, and waits until two operators release it");
    await this.store.markSettled(row.id, { transactionHash, transferLogIndex: logIndex, blockNumber });
    return standing;
  }

  /** Renews the lease while the request runs, so only a crash lets it lapse. */
  #hold(row: PaymentRow, payload: PaymentPayload, lease: string): HeldPayment {
    const heartbeat = setInterval(() => this.store.lease(row.id, lease).catch((err) => this.log.warn({ err }, "could not renew a payment lease")), LEASE_MS / 3);
    heartbeat.unref();
    return {
      row, payload, lease, standing: null,
      release: async () => {
        clearInterval(heartbeat);
        await this.store.unlease(row.id, lease).catch((err) => this.log.warn({ err }, "could not release a payment lease"));
      },
    };
  }

  /** Whether the payer made this authorization. Checked before anything is stored or shown to a facilitator. */
  async #genuine(signature: Hex, message: z.infer<typeof authorizationSchema>["authorization"]): Promise<boolean> {
    const { env, chain } = this.config;
    const typed = {
      domain: { name: env.X402_ASSET_NAME, version: env.X402_ASSET_VERSION, chainId: chain.chainId, verifyingContract: chain.usdg },
      types: TRANSFER_WITH_AUTHORIZATION, primaryType: "TransferWithAuthorization" as const, message, signature,
    };
    if (signature.length === 132 && isAddressEqual(await recoverTypedDataAddress(typed).catch(() => zeroAddress), message.from)) return true;
    // Otherwise only a contract wallet can say.
    if ((await rpc(this.chain.client.getCode({ address: message.from }))) === undefined) return false;
    return rpc(this.chain.client.verifyTypedData({ ...typed, address: message.from }));
  }

  /**
   * Has the facilitator check the signature and balance. CANON has not asked for a charge at this point, but whoever has
   * seen an authorization can submit it. So whatever the answer, the payment stays on record until it cannot be spent.
   */
  async #verified(held: HeldPayment, seenBefore: boolean): Promise<HeldPayment> {
    const { row, payload } = held;
    let reason: string | undefined;
    try {
      // Then a facilitator would call it used, but it was used to pay for this call.
      if (seenBefore && (await this.#isSpent(row))) return held;
      await this.ready();
      const [requirements] = await this.#requirements(BigInt(row.amountUnits), row.payTo);
      const result = await this.#server.verifyPayment(payload, requirements as PaymentRequirements);
      if (result.isValid && result.payer && isAddressEqual(result.payer as Address, row.payer as Address)) return held;
      reason = result.invalidReason ?? "invalid payment";
    } catch (error) {
      await held.release();
      this.log.warn({ err: error }, "facilitator verify failed");
      throw new CanonError("UPSTREAM_UNAVAILABLE", "The x402 facilitator could not verify the payment", { cause: error });
    }
    await held.release();
    // Not a request for another payment: the facilitator has seen this one, and could still submit it.
    throw new CanonError("PAYMENT_ERROR", `The x402 facilitator did not accept the payment: ${reason}`);
  }

  /** The block in which an authorization was used or cancelled before CANON first saw it. Null if that is too long ago. */
  async #spentIn(authorizer: Address, nonce: Hex, head: bigint): Promise<bigint | null> {
    const { client } = this.chain;
    for (let to = head; to >= 0n && head - to < MAX_LOOKBACK; to -= LOG_WINDOW) {
      const range = { address: this.config.chain.usdg, abi: usdgAbi, args: { authorizer, nonce }, fromBlock: to >= LOG_WINDOW ? to - LOG_WINDOW + 1n : 0n, toBlock: to } as const;
      const [used, cancelled] = await rpc(Promise.all([client.getContractEvents({ ...range, eventName: "AuthorizationUsed" }), client.getContractEvents({ ...range, eventName: "AuthorizationCanceled" })]));
      const event = used[0] ?? cancelled[0];
      if (event) return event.blockNumber;
    }
    return null;
  }

  /**
   * What became of the payment in a request, for an error about it. Relies on finalized records and on the chain, and on
   * nothing that failed before. `isPayer` tells whether the request proves who sent it. Anyone else learns no more than
   * the chain shows everybody. Never throws: if it cannot be found out, that is the answer.
   */
  async stateOf(payment: unknown, isPayer: (row: PaymentRow) => boolean, look: boolean): Promise<PaymentState> {
    const parsed = authorizationSchema.safeParse((payment as PaymentPayload | null)?.payload);
    const unknown = { status: "may_be_charged", transactionHash: null, retry: true, mayPayAgain: false } as const;
    if (!parsed.success) return { ...unknown, authorizationNonce: null, validBefore: null, because: "CANON cannot read this payment and tell which one it is" };
    const { nonce, validBefore } = parsed.data.authorization;
    const about = { authorizationNonce: nonce, validBefore: validBefore < 10n ** 11n ? new Date(Number(validBefore) * 1000).toISOString() : null };
    if (!look) return { ...unknown, ...about, because: "It was not checked what became of this payment" };
    let timer: NodeJS.Timeout | undefined;
    const late = new Promise<never>((_, reject) => (timer = setTimeout(() => reject(new Error("timeout")), STATE_TIMEOUT_MS)));
    try {
      return { ...unknown, ...about, ...(await Promise.race([this.#findState(payment, parsed.data.authorization, isPayer), late])) };
    } catch (err) {
      this.log.warn({ err, authorizationNonce: nonce }, "could not find out what became of a payment");
      return { ...unknown, ...about, because: "It could not be checked what became of this payment" };
    } finally {
      clearTimeout(timer);
    }
  }

  async #findState(payment: unknown, { from: payer, nonce, validBefore }: z.infer<typeof authorizationSchema>["authorization"], isPayer: (row: PaymentRow) => boolean): Promise<Partial<PaymentState>> {
    const { key, signatureHash } = this.#identify(payment) as { key: string; signatureHash: Hex };
    const never = { status: "never_charged_final", retry: false, mayPayAgain: true } as const;
    const row = await this.store.findPayment({ authorizationKey: key });
    if (!row) {
      await this.chain.assertChain();
      // In this order, so that a block finalized meanwhile cannot hide a transfer.
      const finalized = await this.#finalized();
      if (await this.#isSpent({ asset: this.config.chain.usdg, payer, authorizationNonce: nonce })) return { because: "This payment was already used or cancelled, and CANON has no record of what for" };
      return finalized.timestamp >= validBefore ? never : { status: "not_submitted", mayPayAgain: true };
    }
    if (!same(row.signatureHash, signatureHash) || !isPayer(row)) return { because: "This request does not prove that it comes from the payer. That takes exactly the request, the payment and the retrieval nonce of the first time" };
    if (row.paidUnits !== null) return { status: "charged_final", transactionHash: row.transactionHash, retry: false, because: otherAmount(row, row.paidUnits) };
    if (row.status === "void" || row.status === "reversed") return never;
    const retry = isOpen(row) || (row.status === "signed" && (row.retainUntil ?? 0) >= Date.now());
    // A response that was lost is marked as finished without a look at the chain.
    if (row.finalizedAt !== null && row.failureReason === null && row.transactionHash) return { status: "charged_final", transactionHash: row.transactionHash, retry };
    const finalized = await this.#finalized();
    const outcome = await this.#observe(row, finalized);
    switch (outcome.status) {
      case "paid":
        return { status: BigInt(outcome.blockNumber) <= finalized.number ? "charged_final" : "charged_not_final", transactionHash: outcome.transactionHash, retry };
      case "void":
        return never;
      case "otherwise":
        return { status: "charged_final", transactionHash: outcome.transactionHash, retry: false, because: otherAmount(row, outcome.paidUnits) };
      case "doomed":
        return { because: `It looks as if ${outcome.reason}, but that is not final yet` };
      case "confirming":
        return { because: "This payment was used, and is waiting for confirmations" };
      case "unused":
        // Once it was submitted, it can still arrive.
        return row.status === "claimed" || row.status === "prepared" ? { status: "not_submitted", retry: this.enforced } : { because: "This payment was submitted and has not arrived yet" };
    }
  }

  #balance(payer: Address): Promise<bigint> {
    return rpc(this.chain.client.readContract({ address: this.config.chain.usdg, abi: usdgAbi, functionName: "balanceOf", args: [payer] }));
  }

  #isSpent(row: Pick<PaymentRow, "asset" | "payer" | "authorizationNonce">): Promise<boolean> {
    return rpc(this.chain.client.readContract({ address: row.asset as Address, abi: usdgAbi, functionName: "authorizationState", args: [row.payer as Address, row.authorizationNonce as Hex] }));
  }

  #notCollecting({ validBefore }: PaymentRow): CanonError {
    return new CanonError("PAYMENT_ERROR", `Payments are turned off, so CANON is not collecting this one. Repeat the request without a payment for a free answer. If this payment is still taken before ${new Date(validBefore * 1000).toISOString()}, a retry with it delivers the response`);
  }

  /** The error for a payment that will never happen. This is the only case in which signing a new one is right. */
  async voided(row: PaymentRow, input: PaidRequest): Promise<PaymentRequiredError | CanonError> {
    if (!this.enforced) return new CanonError("INVALID_REQUEST", `This payment was not taken: ${row.failureReason}. Payments are now turned off, so repeat the request without one`);
    return this.#demand({ ...input, units: input.units || BigInt(row.amountUnits) }, `This payment was not taken: ${row.failureReason}. Sign a new one`);
  }

  /**
   * Collects a prepared payment and proves onchain that it arrived. Submitting the same authorization again is safe,
   * because the token accepts it once. Returns the row as settled, signed or void, and throws while that is unknown.
   */
  async settle({ row: held, payload }: HeldPayment): Promise<PaymentRow> {
    let row = held.status === "settled" ? await this.#recheck(held) : held;
    if (!["prepared", "settling"].includes(row.status)) return row;
    let reason = "";
    let outcome: Outcome = { status: "unused" };
    try {
      // An earlier attempt may have moved the money. The chain says so before anything is sent again.
      const submitted = row.status === "settling";
      if (!submitted) row = await this.store.markSettling(row.id);
      if (submitted || !this.enforced) outcome = await this.#wait(row, null);
      if (outcome.status === "unused" && !this.enforced) throw this.#notCollecting(row);
      if (outcome.status === "unused") {
        let hint: Hex | null = null;
        try {
          await this.ready();
          const [requirements] = await this.#requirements(BigInt(row.amountUnits), row.payTo);
          // Do not take money while it could not be decided what to give for it.
          await this.decider.ready();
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
      if (!(error instanceof CanonError) || error.code === "PAYMENT_ERROR") throw error;
      throw new CanonError("PAYMENT_ERROR", "Settlement could not be confirmed onchain yet", { cause: error });
    }
    const resolved = await this.#apply(row, outcome);
    if (resolved) return resolved;
    if (outcome.status === "doomed")
      throw new CanonError("PAYMENT_ERROR", `It looks as if ${outcome.reason}. This is certain only once the chain has finalized it, which can take 20 minutes or more. A retry with the same payment then says so, or delivers the response if the payment did arrive`);
    if (outcome.status === "void") throw heldError(row);
    if (outcome.status === "confirming") throw new CanonError("PAYMENT_ERROR", "The payment is waiting for confirmations");
    throw new CanonError("PAYMENT_ERROR", `The payment has not settled yet${reason && ` (${reason})`}`);
  }

  async #apply(row: PaymentRow, outcome: Outcome): Promise<PaymentRow | null> {
    if (outcome.status === "void") {
      const level = row.status === "signed" ? "error" : "info";
      this.log[level]({ payment: row.id, was: row.status, reason: outcome.reason }, row.status === "signed" ? "a delivered response lost its payment in a reorganization" : "payment is void");
      if (row.status === "signed") return this.store.voidPayment(row.id, outcome.reason, row.status);
      const standing = await this.decider.decide(registration(row), "void", null);
      if (!standing || standing.decision === "void") return this.store.voidPayment(row.id, outcome.reason, row.status);
      if (standing.decision === "response") return this.store.reversePayment(row.id, outcome.reason);
      if (standing.decision === null) {
        this.log.info({ payment: row.id, held: standing.held }, "a held payment was never made. Once two operators have released it, it is void");
        return null;
      }
      throw new Error(`payment ${row.id} was never made, but the decision about it is ${standing.decision}`);
    }
    if (outcome.status === "otherwise") {
      const { status: _, reason, ...transfer } = outcome;
      this.log.error({ payment: row.id, was: row.status, agreed: row.amountUnits, ...transfer }, "an authorization sent CANON another amount than was agreed. Nothing is delivered or decided, and people have to look at it");
      return this.store.markPaidOtherwise(row.id, transfer, reason);
    }
    if (outcome.status !== "paid") return null;
    const { status: _, ...transfer } = outcome;
    return this.store.markSettled(row.id, transfer);
  }

  /** Before a payment that settled a while ago is signed for: is it still there? */
  async #recheck(row: PaymentRow): Promise<PaymentRow> {
    if (row.finalizedAt !== null) return row;
    try {
      const outcome = await this.#observe(row);
      if (outcome.status === "paid" && outcome.transactionHash === row.transactionHash) return row;
      return await this.store.unsettle(row.id);
    } catch (error) {
      if (!(error instanceof CanonError)) throw error;
      throw new CanonError("PAYMENT_ERROR", "The payment could not be checked onchain", { cause: error });
    }
  }

  /** Observes until the outcome is final or time runs out. `hint` is the transaction the facilitator named, if any. */
  async #wait(row: PaymentRow, hint: Hex | null): Promise<Outcome> {
    const deadline = Date.now() + CONFIRMATION_TIMEOUT_MS;
    for (;;) {
      const outcome = await this.#observe(row);
      if (["paid", "void", "otherwise", "doomed"].includes(outcome.status) || Date.now() > deadline) return outcome;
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

  async #finalized(): Promise<Finalized> {
    const { number, timestamp } = await rpc(this.chain.client.getBlock({ blockTag: "finalized" }));
    return { number, timestamp };
  }

  /**
   * What the chain says about an authorization. Sends nothing. A payment counts at the required depth, and only if the
   * transfer made by this exact authorization has the agreed payer, recipient and amount. That it can never count takes
   * a finalized block, because it cannot be taken back once the payer has been told.
   */
  async #observe(row: PaymentRow, known?: Finalized): Promise<Outcome> {
    const { client } = this.chain;
    await this.chain.assertChain();
    const [address, authorizer, nonce] = [row.asset as Address, row.payer as Address, row.authorizationNonce as Hex];
    const head = await rpc(client.getBlockNumber({ cacheTime: 0 }));
    const margin = BigInt(this.config.env.X402_CONFIRMATIONS - 1);
    const depth = head > margin ? head - margin : 0n;
    const spentAt = (blockNumber: bigint) => rpc(client.readContract({ address, abi: usdgAbi, functionName: "authorizationState", args: [authorizer, nonce], blockNumber }));
    const never = async (reason: string, isFinal: (finalized: Finalized) => boolean): Promise<Outcome> =>
      ({ status: isFinal(known ?? (await this.#finalized())) ? "void" : "doomed", reason });
    const [spent, spentNow, block] = await Promise.all([spentAt(depth), spentAt(head), rpc(client.getBlock({ blockNumber: depth }))]);
    if (!spent) {
      if (spentNow) return { status: "confirming" };
      const expired = ({ timestamp }: Pick<Block, "timestamp">) => timestamp >= BigInt(row.validBefore);
      // Block times only increase, so after a finalized one the token refuses it for ever.
      return expired(block) ? never("the authorization expired unused", (finalized) => finalized.number <= depth && expired(finalized)) : { status: "unused" };
    }
    for (let from = BigInt(row.claimedAtBlock); from <= depth; from += LOG_WINDOW) {
      const to = from + LOG_WINDOW - 1n;
      const range = { address, abi: usdgAbi, args: { authorizer, nonce }, fromBlock: from, toBlock: to < depth ? to : depth } as const;
      const [[used], [cancelled]] = await rpc(
        Promise.all([client.getContractEvents({ ...range, eventName: "AuthorizationUsed" }), client.getContractEvents({ ...range, eventName: "AuthorizationCanceled" })]),
      );
      if (cancelled) return never("the payer cancelled the authorization", (finalized) => cancelled.blockNumber <= finalized.number);
      if (!used) continue;
      const receipt = await rpc(client.getTransactionReceipt({ hash: used.transactionHash }));
      const match = matchPayment(receipt.logs, { asset: address, payer: authorizer, payTo: row.payTo as Address, amount: BigInt(row.amountUnits), authorizationNonce: nonce });
      if (match) return { status: "paid", transactionHash: receipt.transactionHash, transferLogIndex: match.logIndex, blockNumber: receipt.blockNumber.toString() };
      const [other] = authorizedTransfers(receipt.logs, address).filter((t) => t.authorizationNonce === nonce && isAddressEqual(t.authorizer, authorizer)).map((t) => t.transfer);
      if (other && other.value > 0n && isAddressEqual(other.to, row.payTo as Address)) {
        const reason = `the authorization sent ${other.value} units instead of ${row.amountUnits}, in ${receipt.transactionHash}`;
        if (receipt.blockNumber > (known ?? (await this.#finalized())).number) return { status: "doomed", reason };
        return { status: "otherwise", reason, paidUnits: other.value.toString(), transactionHash: receipt.transactionHash, transferLogIndex: other.logIndex, blockNumber: receipt.blockNumber.toString() };
      }
      return never(`the payer's nonce was spent on something else, in ${receipt.transactionHash}`, (finalized) => receipt.blockNumber <= finalized.number);
    }
    // Spent, but the event is not visible yet, for example on a lagging RPC node.
    return { status: "confirming" };
  }

  /** Runs `check` on every row that `next` finds, several at a time. Each row is due once a round. */
  async #each(next: () => Promise<PaymentRow[]>, check: (row: PaymentRow) => Promise<void>): Promise<void> {
    for (let round = 0; round < RECONCILE_ROUNDS; round++) {
      const rows = await next();
      const queue = [...rows];
      const worker = async () => {
        for (let row = queue.shift(); row; row = queue.shift()) await check(row).catch((err) => this.log.warn({ err, payment: row?.id }, "could not check a payment"));
      };
      await Promise.all(Array.from({ length: RECONCILE_WIDTH }, worker));
      if (rows.length < RECONCILE_BATCH) return;
    }
  }

  /**
   * Settles the books by watching the chain: first payments that were interrupted, then, once their blocks are
   * finalized, those already counted. Never submits a payment.
   */
  async reconcile(): Promise<void> {
    if (!this.enforced && !(await this.store.hasOpenPayments())) return;
    const started = Date.now();
    const finalized = await this.#finalized();
    await this.#sender?.finalize(finalized.number);
    await this.#each(async () => (await this.store.unresolvedPayments(RECONCILE_BATCH, finalized.timestamp)).filter((row) => row.updatedAt <= started), (row) => this.#resolve(row.id, finalized));
    await this.#each(() => this.store.unfinalPayments(finalized.number, started, RECONCILE_BATCH), (row) => this.#finalize(row, finalized));
    let last = "";
    for (let rows; (rows = await this.store.settledPayments(last, RECONCILE_BATCH)).length; last = rows.at(-1)!.id) {
      const page = [rows];
      await this.#each(async () => page.shift() ?? [], (row) => this.#follow(row.id));
    }
  }

  /** Finds a settled payment that the witness does not know, and stops the time to collect while one is held. */
  async #follow(id: string): Promise<void> {
    const lease = randomUUID();
    const row = await this.store.lease(id, lease);
    if (!row) return;
    try {
      if (row.status !== "settled") return;
      const standing = (await this.decider.register(registration(row), false)) ?? (await this.#registerLate(row));
      if (!standing) return;
      // Two operators gave it up. Once its block is final, the next round decides for a refund.
      if (standing.held === "closed") await this.store.giveUp(id, "given up by two operators");
      // Nobody could collect one that was not registered, however long ago it was made.
      else if (standing.held) await this.store.pauseCollection(id, standing.held === "unregistered");
      else if (row.heldSince !== null) await this.store.resumeCollection(id);
    } finally {
      await this.store.unlease(id, lease);
    }
  }

  async #resolve(id: string, finalized: Finalized): Promise<void> {
    const lease = randomUUID();
    const row = await this.store.lease(id, lease);
    if (!row) return;
    try {
      if (row.status === "prepared" || row.status === "settling") await this.#apply(row, await this.#observe(row, finalized));
      else if (row.status === "claimed") {
        const outcome = await this.#observe(row, finalized);
        if (outcome.status === "void" || outcome.status === "otherwise") await this.#apply(row, outcome);
        // Paid although no response was ready. The payer can still ask for one until a refund is due.
        if (outcome.status === "paid" && BigInt(outcome.blockNumber) <= finalized.number) await this.#apply(row, outcome);
      }
    } finally {
      await this.store.checked(id, lease);
    }
  }

  async #finalize(row: PaymentRow, finalized: Finalized): Promise<void> {
    await this.store.touchPayment(row.id);
    const outcome = await this.#observe(row, finalized);
    if (outcome.status === "void" || outcome.status === "otherwise") return void (await this.#apply(row, outcome));
    if (outcome.status !== "paid" || BigInt(outcome.blockNumber) > finalized.number) return void this.log.warn({ payment: row.id, status: outcome.status }, "a payment is no longer where it was confirmed");
    const { status: _, ...transfer } = outcome;
    if (transfer.transactionHash !== row.transactionHash) this.log.error({ payment: row.id, signed: row.transactionHash, now: transfer.transactionHash }, "a reorganization moved a payment to another transaction");
    await this.store.finalizePayment(row.id, transfer);
  }
}
