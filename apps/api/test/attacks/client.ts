import { randomNonce } from "@canon/core";
import { decodePaymentRequiredHeader, encodePaymentSignatureHeader } from "@x402/core/http";
import type { LocalAccount } from "viem";
import { ACCESS_TYPES } from "../../src/access.js";
import { type Chain, USDG, accounts, signPayment } from "../harness.js";

/** A caller of the API who pays with real signatures on the local chain. */
export const WALLET = `/v1/wallet/state?address=${USDG}`;
export const PRICE = 2000n;
export const JSON_HEADERS = { "content-type": "application/json" };

export interface Payment {
  payload: any;
  headers: Record<string, string>;
  key: string;
}
type Base = { url: string };

export const post = (body: string): RequestInit => ({ method: "POST", headers: JSON_HEADERS, body });

export function present(payload: any, retrievalNonce: string = randomNonce()): Payment {
  const { from, nonce } = payload.payload.authorization;
  return {
    payload, key: `eip155:4663:${USDG}:${from}:${nonce}`.toLowerCase(),
    headers: { "payment-signature": encodePaymentSignatureHeader(payload), "x-canon-retrieval-nonce": retrievalNonce },
  };
}

export const termsOf = async (api: Base, path = WALLET, init?: RequestInit) =>
  decodePaymentRequiredHeader((await fetch(api.url + path, init)).headers.get("payment-required") as string);

/** Signs a payment for a request without sending it. `seconds` shortens its validity. */
export async function authorize(api: Base, path = WALLET, init?: RequestInit, seconds?: number, payer = accounts.payer): Promise<Payment> {
  const terms = await termsOf(api, path, init);
  const { payload, retrievalNonce } = await signPayment(terms, payer, seconds);
  return present(payload, retrievalNonce);
}

/** A payment from a contract wallet, whose own code judges the signature, so any bytes will do. */
export async function authorizeAs(from: `0x${string}`, api: Base, path = WALLET): Promise<Payment> {
  const { payload, retrievalNonce } = await signPayment(await termsOf(api, path), { address: from, signTypedData: async () => `0x${"11".repeat(70)}` } as never);
  return present(payload, retrievalNonce);
}

export async function send(api: Base, headers: Record<string, string> = {}, path = WALLET) {
  const response = await fetch(api.url + path, { headers });
  const text = await response.text();
  return { status: response.status, headers: response.headers, text, body: JSON.parse(text) as any };
}

export const vaultBalance = (chain: Chain) => chain.read("MockUSDG", "MockUSDG", USDG, "balanceOf", [chain.vault]) as Promise<bigint>;

/** Submits a payment's authorization without CANON, as anyone who has seen it can, a facilitator above all. */
export function submitDirectly(chain: Chain, { payload }: Payment) {
  const { authorization: a, signature } = payload.payload;
  return chain.send("MockUSDG", "MockUSDG", USDG, "transferWithAuthorization", [a.from, a.to, BigInt(a.value), BigInt(a.validAfter), BigInt(a.validBefore), a.nonce, signature]);
}

/** The headers that prove control of a staked wallet. */
export async function accessHeaders(account: LocalAccount, audience = "http://canon.test", at = Math.floor(Date.now() / 1000)): Promise<Record<string, string>> {
  const message = { wallet: account.address, audience, timestamp: BigInt(at) };
  const signature = await account.signTypedData({ domain: { name: "CANON Access", version: "1", chainId: 4663 }, types: ACCESS_TYPES, primaryType: "AccessRequest", message });
  return { "x-canon-wallet": account.address, "x-canon-timestamp": String(at), "x-canon-signature": signature };
}

export const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

/** The longest time this process, and so an API running in it, could not react to anything. */
export async function longestFreeze(work: () => Promise<unknown>): Promise<number> {
  let [last, longest] = [performance.now(), 0];
  const tick = () => {
    const now = performance.now();
    longest = Math.max(longest, now - last);
    last = now;
  };
  const timer = setInterval(tick, 5);
  try {
    await work();
  } finally {
    tick();
    clearInterval(timer);
  }
  return longest;
}
