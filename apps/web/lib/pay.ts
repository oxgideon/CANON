"use client";
import { type PaymentLimits, createCanonPayment } from "@canon/core/pay";
import type { PaymentRequired } from "@x402/core/types";
import type { Payment } from "./api";
import { type EIP1193Provider, createWalletClient, custom, defineChain, isAddress, parseUnits } from "viem";

declare global {
  interface Window {
    ethereum?: EIP1193Provider;
  }
}

/** USDG on Robinhood Chain. */
const CHAIN_ID = 4663;
const USDG = "0x5fc5360D0400a0Fd4f2af552ADD042D716F1d168";
/** What this page may sign, fixed when it was built. An API that somebody took over must not be able to widen it. */
export function limits(vault = process.env.NEXT_PUBLIC_CANON_VAULT, most = process.env.NEXT_PUBLIC_MAX_USDG_PER_CALL || "0.05"): PaymentLimits {
  if (!vault || !isAddress(vault)) throw new Error("This page was built without CANON's vault address, so it signs no payments");
  return { chainId: CHAIN_ID, asset: USDG, maxAmount: parseUnits(most, 6), payTo: vault };
}

export const hasWallet = () => typeof window !== "undefined" && Boolean(window.ethereum);

/** Asks the browser wallet to sign the USDG authorization. The API submits it, so the payer needs no gas. */
export async function signPayment(required: PaymentRequired, explorerUrl: string): Promise<Payment> {
  if (!window.ethereum) throw new Error("No browser wallet was found");
  const agreed = limits();
  const id = agreed.chainId;
  const chain = defineChain({
    id, name: "Robinhood Chain", nativeCurrency: { name: "Ether", symbol: "ETH", decimals: 18 },
    rpcUrls: { default: { http: [process.env.NEXT_PUBLIC_RPC_URL || "https://rpc.mainnet.chain.robinhood.com"] } },
    blockExplorers: { default: { name: "Blockscout", url: explorerUrl } },
  });
  const wallet = createWalletClient({ chain, transport: custom(window.ethereum) });
  const [address] = await wallet.requestAddresses();
  if (!address) throw new Error("The wallet did not share an account");
  if ((await wallet.getChainId()) !== id) {
    try {
      await wallet.switchChain({ id });
    } catch (error) {
      if ((error as { code?: number }).code === 4001) throw error;
      await wallet.addChain({ chain });
      await wallet.switchChain({ id });
    }
  }
  const signer = { address, signTypedData: (message: Record<string, unknown>) => wallet.signTypedData({ account: address, ...message } as never) };
  const { headers, retrievalNonce } = await createCanonPayment(required, signer as never, agreed);
  return { header: headers["PAYMENT-SIGNATURE"], retrievalNonce };
}
