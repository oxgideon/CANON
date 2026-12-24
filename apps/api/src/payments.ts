import { type ChainContext, CanonError, amountFromUnits, rpc } from "@canon/core";
import { x402Facilitator } from "@x402/core/facilitator";
import { type FacilitatorClient, HTTPFacilitatorClient, x402ResourceServer } from "@x402/core/server";
import { type PaymentPayload, type PaymentRequired, type PaymentRequirements, SettleError, type SettleResponse } from "@x402/core/types";
import { toFacilitatorEvmSigner } from "@x402/evm";
import { ExactEvmScheme as ExactFacilitatorScheme } from "@x402/evm/exact/facilitator";
import { ExactEvmScheme as ExactServerScheme } from "@x402/evm/exact/server";
import type { FastifyBaseLogger } from "fastify";
import {
  type Address, type Hex, createWalletClient, domainSeparator, getAddress, http, isAddressEqual, keccak256, parseEventLogs,
  publicActions, stringToHex, zeroHash,
} from "viem";
import { privateKeyToAccount } from "viem/accounts";
import { z } from "zod";
import type { Config } from "./config.js";
import { usdgAbi } from "./contracts.js";
import type { PaymentRow, Store } from "./db/store.js";

/** Thrown when a call needs payment. Carries the x402 PaymentRequired object to return to the client. */
export class PaymentRequiredError extends Error {
  constructor(readonly required: PaymentRequired) {
    super(required.error ?? "Payment required");
  }
}

export interface PaymentSession {
  id: string;
  /** Collects the money and proves onchain that it arrived. Throws unless both succeed. */
  collect(): Promise<Settlement>;
  /** Call instead of collect() if no response could be produced. The payer is not charged. */
  abandon(): Promise<void>;
}

export interface Settlement {
  response: SettleResponse;
  confirmed: { transactionHash: Hex; blockNumber: string };
}

/** Well under the time after which the store treats a pending payment as abandoned. */
const FACILITATOR_TIMEOUT_MS = 30_000;

const authorizationSchema = z.object({
  signature: z.string().regex(/^0x([0-9a-fA-F]{2})+$/).max(4096),
  authorization: z.object({
    from: z.string().regex(/^0x[0-9a-fA-F]{40}$/).transform((v) => getAddress(v)),
    nonce: z.string().regex(/^0x[0-9a-fA-F]{64}$/).transform((v) => v.toLowerCase() as Hex),
  }),
});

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
      await this.#requirements(1n);
    } catch (error) {
      throw new CanonError("UPSTREAM_UNAVAILABLE", `The x402 facilitator is unreachable or does not support exact payments on ${this.network}`, { cause: error });
    }
  }

  #requirements(units: bigint): Promise<PaymentRequirements[]> {
    return this.#server.buildPaymentRequirements({
      scheme: "exact",
      network: this.network,
      payTo: this.#payTo,
      price: {
        amount: units.toString(),
        asset: this.config.chain.usdg,
        extra: { name: this.config.env.X402_ASSET_NAME, version: this.config.env.X402_ASSET_VERSION },
      },
      maxTimeoutSeconds: 120,
    });
  }

  async begin(input: { kind: string; description: string; url: string; units: bigint; payment: unknown }): Promise<PaymentSession> {
    await this.ready();
    const accepts = await this.#requirements(input.units);
    const demand = async (error: string) =>
      new PaymentRequiredError(
        await this.#server.createPaymentRequiredResponse(accepts, { url: input.url, description: input.description, mimeType: "application/json" }, error),
      );
    if (!input.payment) throw await demand(`This call costs ${amountFromUnits(input.units, 6).decimal} USDG`);

    const payload = input.payment as PaymentPayload;
    const parsed = authorizationSchema.safeParse(payload.payload);
    if (payload.x402Version !== 2 || !parsed.success) throw await demand("Expected an x402 v2 exact payment with an EIP-3009 authorization");
    const requirements = this.#server.findMatchingRequirements(accepts, payload);
    if (!requirements) throw await demand("The payment does not match the current terms");

    const { from: payer, nonce } = parsed.data.authorization;
    const claim = await this.store.claimPayment({
      payer,
      authorizationNonce: nonce,
      authorizationKey: `${this.network}:${requirements.asset}:${payer}:${nonce}`.toLowerCase(),
      signatureHash: keccak256(stringToHex(parsed.data.signature.toLowerCase())),
      kind: input.kind,
      network: requirements.network,
      asset: requirements.asset,
      payTo: requirements.payTo,
      amountUnits: requirements.amount,
      claimedAtBlock: (await rpc(this.chain.client.getBlockNumber({ cacheTime: 0 }))).toString(),
    });
    if (claim.outcome === "used") throw await demand("This payment authorization was already used");
    if (claim.outcome === "busy") throw new CanonError("NONCE_REUSED", "This payment is already being processed; retry shortly");
    const { payment } = claim;

    // A resumed payment may have settled before the earlier attempt failed. If so, do not charge again.
    let earlier: Settlement["confirmed"] | null = null;
    if (claim.outcome === "resumed") {
      try {
        earlier = await this.#findSettlement(payment);
      } catch (error) {
        await this.store.updatePayment(payment.id, { status: "failed", failureReason: "Could not check for an earlier settlement" });
        throw error;
      }
    }
    if (!earlier) {
      let reason: string | undefined;
      try {
        const result = await this.#server.verifyPayment(payload, requirements);
        if (!result.isValid || !result.payer || !isAddressEqual(result.payer as Address, payer)) reason = result.invalidReason ?? "invalid payment";
      } catch (error) {
        this.log.warn({ err: error }, "facilitator verify failed");
        await this.store.releasePayment(payment.id);
        throw new CanonError("UPSTREAM_UNAVAILABLE", "The x402 facilitator could not verify the payment; it was not charged", { cause: error });
      }
      if (reason) {
        await this.store.releasePayment(payment.id);
        throw await demand(`Payment verification failed: ${reason}`);
      }
    }

    return {
      id: payment.id,
      abandon: () => (earlier ? this.store.updatePayment(payment.id, { status: "settled", ...earlier }) : this.store.releasePayment(payment.id)),
      collect: async () => {
        const settlement = earlier ?? (await this.#settle(payload, requirements, payment, demand));
        return {
          confirmed: settlement,
          response: { success: true, payer, transaction: settlement.transactionHash, network: this.network, amount: payment.amountUnits },
        };
      },
    };
  }

  async #settle(
    payload: PaymentPayload,
    requirements: PaymentRequirements,
    payment: PaymentRow,
    demand: (error: string) => Promise<PaymentRequiredError>,
  ): Promise<Settlement["confirmed"]> {
    let transaction: Hex | null = null;
    let reason = "settlement failed";
    // Without an answer, the transfer may still land after we have looked for it.
    let answered = true;
    try {
      const result = await this.#server.settlePayment(payload, requirements);
      if (/^0x[0-9a-fA-F]{64}$/.test(result.transaction)) transaction = result.transaction as Hex;
      if (!result.success) reason = result.errorReason ?? reason;
    } catch (error) {
      if (error instanceof SettleError) reason = error.errorReason ?? reason;
      else answered = false;
      this.log.warn({ err: error }, "facilitator settle failed");
    }
    // The facilitator's word is not enough in either direction. The chain decides.
    const unconfirmed = async (cause?: unknown) => {
      await this.store.updatePayment(payment.id, { status: "settled", failureReason: "awaiting onchain confirmation" });
      return new CanonError("PAYMENT_ERROR", "Settlement could not be confirmed onchain yet. Retry with the same payment; it cannot be charged twice.", { cause });
    };
    let confirmed: Settlement["confirmed"] | null = null;
    let doubt: unknown;
    if (transaction) confirmed = await this.#confirm(payment, transaction).catch((error) => ((doubt = error), null));
    try {
      // A wrong hash must not hide a real transfer, so also look for the authorization itself.
      confirmed ??= await this.#findSettlement(payment);
    } catch (error) {
      throw await unconfirmed(error);
    }
    if (confirmed) {
      // Saved before delivery, so a crash from here on cannot lose track of the payer's money.
      await this.store.updatePayment(payment.id, confirmed);
      return confirmed;
    }
    if (doubt || !answered) throw await unconfirmed(doubt);
    await this.store.updatePayment(payment.id, { status: "failed", failureReason: reason });
    throw await demand(`Payment was not settled: ${reason}`);
  }

  /** Checks that the transaction moved exactly this payment, using exactly this authorization. Null if it did not. */
  async #confirm(payment: PaymentRow, hash: Hex): Promise<Settlement["confirmed"] | null> {
    const receipt = await rpc(this.chain.client.waitForTransactionReceipt({ hash, timeout: 20_000, pollingInterval: 500 }));
    if (receipt.status !== "success") return null;
    const logs = parseEventLogs({ abi: usdgAbi, logs: receipt.logs }).filter((log) => isAddressEqual(log.address, payment.asset as Address));
    const used = logs.some(
      (log) => log.eventName === "AuthorizationUsed" && isAddressEqual(log.args.authorizer, payment.payer as Address) && log.args.nonce === payment.authorizationNonce,
    );
    const paid = logs.some(
      (log) =>
        log.eventName === "Transfer" && isAddressEqual(log.args.from, payment.payer as Address) &&
        isAddressEqual(log.args.to, payment.payTo as Address) && log.args.value === BigInt(payment.amountUnits),
    );
    return used && paid ? { transactionHash: receipt.transactionHash, blockNumber: receipt.blockNumber.toString() } : null;
  }

  async #findSettlement(payment: PaymentRow): Promise<Settlement["confirmed"] | null> {
    const { client } = this.chain;
    const args = { authorizer: payment.payer as Address, nonce: payment.authorizationNonce as Hex };
    const address = payment.asset as Address;
    const used = await rpc(client.readContract({ address, abi: usdgAbi, functionName: "authorizationState", args: [args.authorizer, args.nonce] }));
    if (!used) return null;
    if (payment.transactionHash) {
      const known = await this.#confirm(payment, payment.transactionHash as Hex);
      if (known) return known;
    }
    const [event] = await rpc(client.getContractEvents({ address, abi: usdgAbi, eventName: "AuthorizationUsed", args, fromBlock: BigInt(payment.claimedAtBlock), toBlock: "latest" }));
    return event ? this.#confirm(payment, event.transactionHash) : null;
  }
}
