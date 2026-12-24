import { type ChainContext, CanonError } from "@canon/core";
import { x402Facilitator } from "@x402/core/facilitator";
import type { FacilitatorClient } from "@x402/core/server";
import { toFacilitatorEvmSigner } from "@x402/evm";
import { ExactEvmScheme } from "@x402/evm/exact/facilitator";
import { type Address, type EstimateContractGasParameters, type Hex, createWalletClient, http, isAddressEqual, publicActions } from "viem";
import { privateKeyToAccount } from "viem/accounts";
import type { Config } from "./config.js";

/** A payer whose settlements keep failing pays nothing for them, but the gas wallet does. */
const MAX_REVERTS = 3;
const REVERT_MEMORY_MS = 3_600_000;
const MAX_REMEMBERED = 10_000;

/** Counts failed settlements by payer. In memory: a restart forgets them. */
class Reverts {
  readonly #seen = new Map<string, { count: number; until: number }>();
  add(payer: string): void {
    const count = this.blocked(payer) ? MAX_REVERTS : (this.#seen.get(payer)?.count ?? 0) + 1;
    this.#seen.delete(payer);
    this.#seen.set(payer, { count, until: Date.now() + REVERT_MEMORY_MS });
    const [oldest] = this.#seen.keys();
    if (this.#seen.size > MAX_REMEMBERED && oldest) this.#seen.delete(oldest);
  }
  blocked(payer: string): boolean {
    const entry = this.#seen.get(payer);
    if (entry && entry.until < Date.now()) this.#seen.delete(payer);
    return (this.#seen.get(payer)?.count ?? 0) >= MAX_REVERTS;
  }
}

/**
 * Runs settlement in this process with the operator's own gas wallet, using the official x402 facilitator code.
 *
 * USDG lets a contract check a payment's signature, and that contract is written by the payer. It can use any amount of
 * gas, and can behave differently in a simulation. So the wallet signs only transfers of USDG, at a gas limit just
 * above the estimate and never above X402_MAX_SETTLEMENT_GAS, and stops paying for payers whose transfers fail. The
 * hard limit per settlement is that cap: a payer whose transfers succeed can use all of it every time.
 */
export function selfHostedFacilitator(config: Config, key: Hex, chain: ChainContext): FacilitatorClient {
  const wallet = createWalletClient({ account: privateKeyToAccount(key), chain: chain.client.chain, transport: http(config.chain.rpcUrl) }).extend(publicActions);
  const maxGas = BigInt(config.env.X402_MAX_SETTLEMENT_GAS);
  const reverts = new Reverts();
  const payerOf = new Map<Hex, string>();

  type Call = { address: Address; functionName: string; args: readonly unknown[] };
  const isTransfer = (call: Call) => call.functionName === "transferWithAuthorization" && isAddressEqual(call.address, config.chain.usdg);
  const payer = (call: Call) => String(call.args[0]).toLowerCase();
  async function affordable(call: Call): Promise<bigint> {
    if (reverts.blocked(payer(call))) throw new CanonError("PAYMENT_ERROR", "Too many transfers by this payer have failed");
    const estimate = await wallet.estimateContractGas({ ...call, account: wallet.account } as unknown as EstimateContractGasParameters);
    if (estimate > maxGas) throw new CanonError("PAYMENT_ERROR", `The transfer needs ${estimate} gas, above the limit of ${maxGas}`);
    const limit = (estimate * 5n) / 4n;
    return limit < maxGas ? limit : maxGas;
  }

  const signer = toFacilitatorEvmSigner({
    address: wallet.account.address,
    // The facilitator simulates a transfer before it accepts a payment. Estimating runs the same call.
    readContract: async (args) => (isTransfer(args as Call) ? void (await affordable(args as Call)) : wallet.readContract(args as never)),
    verifyTypedData: (args) => wallet.verifyTypedData(args as never),
    writeContract: async (args) => {
      const call = args as Call;
      if (!isTransfer(call)) throw new CanonError("PAYMENT_ERROR", "The gas wallet only sends USDG transfers");
      const hash = await wallet.writeContract({ ...args, gas: await affordable(call) } as never);
      payerOf.set(hash, payer(call));
      return hash;
    },
    sendTransaction: async () => {
      throw new CanonError("PAYMENT_ERROR", "The gas wallet only sends USDG transfers");
    },
    waitForTransactionReceipt: async ({ hash }) => {
      try {
        const receipt = await wallet.waitForTransactionReceipt({ hash });
        const from = payerOf.get(hash);
        if (receipt.status === "reverted" && from) reverts.add(from);
        return receipt;
      } finally {
        payerOf.delete(hash);
      }
    },
    getCode: (args) => wallet.getCode(args),
  });
  const facilitator = new x402Facilitator().register(`eip155:${config.chain.chainId}`, new ExactEvmScheme(signer));
  return {
    verify: (payload, requirements) => facilitator.verify(payload, requirements),
    settle: (payload, requirements) => facilitator.settle(payload, requirements),
    getSupported: async () => facilitator.getSupported() as Awaited<ReturnType<FacilitatorClient["getSupported"]>>,
  };
}
