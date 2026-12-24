"use client";
import { x402Client } from "@x402/core/client";
import { encodePaymentSignatureHeader } from "@x402/core/http";
import type { PaymentRequired } from "@x402/core/types";
import { ExactEvmScheme } from "@x402/evm/exact/client";
import type { Payment } from "./api";
import { type EIP1193Provider, createWalletClient, custom, defineChain, toHex } from "viem";

declare global {
  interface Window {
    ethereum?: EIP1193Provider;
  }
}

export const hasWallet = () => typeof window !== "undefined" && Boolean(window.ethereum);

/** Asks the browser wallet to sign the USDG authorization. The API submits it, so the payer needs no gas. */
export async function signPayment(required: PaymentRequired, explorerUrl: string): Promise<Payment> {
  if (!window.ethereum) throw new Error("No browser wallet was found");
  const network = required.accepts[0]?.network ?? "";
  const id = Number(network.split(":")[1]);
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
  const payload = await new x402Client().register(network as `eip155:${number}`, new ExactEvmScheme(signer as never)).createPaymentPayload(required);
  return { header: encodePaymentSignatureHeader(payload), retrievalNonce: toHex(crypto.getRandomValues(new Uint8Array(32))) };
}
