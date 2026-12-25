"use client";
import { checkLegacyAttestation, LEGACY_VERSION } from "@canon/core/legacy";
import { type PaymentLimits, createCanonPayment } from "@canon/core/pay";
import { type PublishedList, type Reader, followLists, verifyPaidResponse } from "@canon/core/register";
import { type CanonicalEnvelope, checkAttestation, verifyCanonicalEnvelope } from "@canon/core/verify";
import type { PaymentRequired } from "@x402/core/types";
import { type Info, type Payment, PINNED_SIGNER, getJson } from "./api";
import { MAINNET_ID, NETWORK } from "./network";
import { type EIP1193Provider, type Hex, createPublicClient, createWalletClient, custom, defineChain, http, isAddress, parseUnits } from "viem";

declare global {
  interface Window {
    ethereum?: EIP1193Provider;
  }
}

/** USDG on Robinhood Chain, and the test token on a test chain. */
const CHAIN_ID = NETWORK.chainId;
const USDG = "0x5fc5360D0400a0Fd4f2af552ADD042D716F1d168";
const RPC_URL = NETWORK.rpcUrl;
/** What this page may sign, fixed when it was built. An API that somebody took over must not be able to widen it. */
export function limits(vault = process.env.NEXT_PUBLIC_CANON_VAULT, most = process.env.NEXT_PUBLIC_MAX_USDG_PER_CALL || "0.05"): PaymentLimits {
  if (!vault || !isAddress(vault)) throw new Error("This page was built without CANON's vault address, so it signs no payments");
  return { chainId: CHAIN_ID, asset: USDG, maxAmount: parseUnits(most, 6), payTo: vault };
}

/** On a test chain only the shared test wallet pays, so that nobody has to connect a wallet of their own there. */
export const hasWallet = () => (NETWORK.chainId !== MAINNET_ID ? Boolean(NETWORK.walletKey) : typeof window !== "undefined" && Boolean(window.ethereum));

/** Asks the browser wallet to sign the USDG authorization. The API submits it, so the payer needs no gas. */
export async function signPayment(required: PaymentRequired, explorerUrl: string): Promise<Payment> {
  if (CHAIN_ID !== MAINNET_ID) {
    if (!NETWORK.walletKey) throw new Error("This test environment has no test wallet");
    const { privateKeyToAccount } = await import("viem/accounts");
    const { headers, retrievalNonce } = await createCanonPayment(required, privateKeyToAccount(NETWORK.walletKey), limits());
    return { header: headers["PAYMENT-SIGNATURE"], retrievalNonce };
  }
  if (!window.ethereum) throw new Error("No browser wallet was found");
  const agreed = limits();
  const id = agreed.chainId;
  const chain = defineChain({
    id, name: "Robinhood Chain", nativeCurrency: { name: "Ether", symbol: "ETH", decimals: 18 },
    rpcUrls: { default: { http: [RPC_URL] } },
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

export interface Checked { tone: "good" | "warn" | "bad"; label: string; reason: string | null; expired: boolean; staleNow: boolean }
/** Where the page takes what it needs. Only `pin` and `signer` are trusted, and they were fixed when it was built. */
export interface CheckOptions { pin: string | null; signer: string | null; client: Reader | null; lists: () => Promise<readonly PublishedList[]>; published: () => Promise<string>; now?: Date }
const defaults = (): CheckOptions => ({
  pin: process.env.NEXT_PUBLIC_OPERATOR_LIST || null, signer: PINNED_SIGNER, client: createPublicClient({ transport: http(RPC_URL) }),
  lists: async () => (await getJson<{ lists: PublishedList[] }>("/v1/operators")).lists,
  published: async () => (await getJson<Info>("/v1/oracle/info")).signer.free,
});

/**
 * What this browser can say about a response by itself. One that names a payment is valid only with the signatures of the
 * API, the checker and both keepers, with the payment on the chain, and with its entry in the public register.
 */
export async function checkResponse(envelope: unknown, options: Partial<CheckOptions> = {}): Promise<Checked> {
  const { pin, signer, client, lists, published, now } = { ...defaults(), ...options };
  const { attestation, schemaVersion } = (envelope ?? {}) as Partial<CanonicalEnvelope>;
  const { release: _, ...signed } = (envelope ?? {}) as CanonicalEnvelope & { release?: unknown };
  if ((schemaVersion as string) === LEGACY_VERSION) {
    const { valid, reason, expired, staleNow } = await checkLegacyAttestation(envelope, String(attestation?.signer));
    return { tone: valid ? "warn" : "bad", label: valid ? "Old format, proves nothing" : "Invalid", expired, staleNow, reason: reason ?? "Its one signature could have been made by whoever has the old key. Only the archive that the operators approved shows whether CANON sent it, and nothing in it shows a payment." };
  }
  const intact = await checkAttestation(signed, String(attestation?.signer), { now });
  const { expired, staleNow } = intact;
  if (attestation?.paymentTransactionHash) {
    const unknown = (reason: string) => ({ tone: "warn", label: "Payment not verified", reason, expired, staleNow }) as const;
    if (!intact.valid) return { tone: "bad", label: "Invalid", reason: intact.reason, expired, staleNow };
    const at = /^([1-9]\d{0,8}):(0x[0-9a-f]{64})$/.exec(pin ?? "");
    if (!at) return unknown("This page was built without the list of operators to trust, so it cannot tell whose signatures count.");
    let rules: Awaited<ReturnType<typeof followLists>>;
    try {
      rules = await followLists({ version: Number(at[1]), hash: at[2] as Hex }, await lists());
    } catch (error) {
      return unknown(`The lists of operators could not be followed: ${(error as Error).message}`);
    }
    const checked = await verifyPaidResponse(envelope, { rules, client, now });
    if (checked.status === "valid") return { tone: "good", label: "Verified, and paid for", reason: null, expired: checked.expired, staleNow };
    return checked.status === "invalid" ? { tone: "bad", label: "Invalid", reason: checked.reason, expired, staleNow } : unknown(checked.reason);
  }
  const result = await verifyCanonicalEnvelope(signed, signer ?? (await published()), { now });
  return { tone: result.valid ? "good" : "bad", label: result.valid ? "Signed, and not a paid response" : "Invalid", reason: result.reason, expired: result.expired, staleNow: result.staleNow };
}
