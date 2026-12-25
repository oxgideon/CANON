import { type Address, type Hex, bytesToHex, encodeAbiParameters, getAddress, isAddressEqual, keccak256 } from "viem";

/** Names the one CANON deployment that may take a payment. It is in every 402 response, as `extra.canon`. */
export interface PaymentBinding {
  scheme: typeof PAYMENT_SCHEME;
  /** The public address of the API. */
  api: string;
  /** One database of payments. */
  deployment: string;
  /** Changes whenever the deployment may have forgotten payments. */
  epoch: string;
}
/** A client that knows only the first scheme refuses this one before it signs, so it cannot pay for a response that it could not check. */
export const PAYMENT_SCHEME = "CANON payment/2";
/** CANON takes no authorization that is good for longer, and a client should sign none. */
export const MAX_AUTHORIZATION_SECONDS = 900;

/**
 * The EIP-3009 nonce of a payment. It commits to the deployment, so no other one can take the payment for its own, and
 * to the client's secret retrieval nonce, so only the client can prove that the payment is theirs.
 */
export function paymentNonce({ api, deployment, epoch }: Pick<PaymentBinding, "api" | "deployment" | "epoch">, retrievalNonce: string): Hex {
  const text = { type: "string" } as const;
  return keccak256(encodeAbiParameters([text, text, text, text, { type: "bytes32" }], [PAYMENT_SCHEME, api, deployment, epoch, retrievalNonce as Hex]));
}

interface Terms {
  scheme: string;
  network: string;
  asset: string;
  amount: string;
  payTo: string;
  maxTimeoutSeconds: number;
  extra?: Record<string, unknown>;
}
/** The parts of an x402 v2 PaymentRequired that are needed here, so that this works without the x402 packages. */
export interface PaymentTerms {
  x402Version: number;
  accepts: readonly Terms[];
  resource?: unknown;
}

export interface PaymentSigner {
  address: Address;
  signTypedData(message: never): Promise<Hex>;
}

export interface CanonPayment {
  /** The x402 payment payload: goes in `_meta["x402/payment"]` over MCP. */
  payload: { x402Version: 2; resource?: unknown; accepted: Terms; payload: { signature: Hex; authorization: Record<"from" | "to" | "value" | "validAfter" | "validBefore" | "nonce", string> } };
  /** Secret. Whoever has it and the payment can fetch the response. */
  retrievalNonce: Hex;
  /** The headers of a paid REST request. */
  headers: { "PAYMENT-SIGNATURE": string; "X-Canon-Retrieval-Nonce": string };
}

export interface PaymentLimits {
  /** What you agreed to: the chain, the token, the most to pay in the token's units, and the vault to pay. All from your configuration, and none from the response. */
  chainId: number;
  asset: Address;
  maxAmount: bigint;
  payTo: Address;
  /** The API you mean to pay. If set, terms that name another one are refused. */
  api?: string;
}

const base64 = (text: string) => btoa(Array.from(new TextEncoder().encode(text), (byte) => String.fromCharCode(byte)).join(""));

/**
 * Signs the USDG authorization that a 402 response of CANON asks for. An ordinary x402 client cannot do this, because it
 * picks a random payment nonce. Save the result before you send it, and use it for every retry.
 */
export async function createCanonPayment(required: PaymentTerms, signer: PaymentSigner, limits: PaymentLimits): Promise<CanonPayment> {
  const network = `eip155:${limits.chainId}`;
  const terms = required.accepts.find((t) => t.scheme === "exact" && t.network === network && isAddressEqual(t.asset as Address, limits.asset));
  if (required.x402Version !== 2 || !terms) throw new Error("The API did not offer the expected token on the expected chain");
  const { name, version, canon } = (terms.extra ?? {}) as { name?: string; version?: string; canon?: PaymentBinding };
  if (!name || !version || canon?.scheme !== PAYMENT_SCHEME || !canon.api || !canon.deployment || !canon.epoch) throw new Error("The terms do not say which CANON deployment they are for");
  if (limits.api !== undefined && canon.api !== limits.api) throw new Error(`The terms are for ${canon.api}, not ${limits.api}`);
  // Only money that reached CANON's own vault can ever buy a response or be refunded.
  if (!limits.payTo) throw new Error("Set limits.payTo to the vault that you mean to pay");
  if (!isAddressEqual(terms.payTo as Address, limits.payTo)) throw new Error(`The terms ask to pay ${terms.payTo}, not ${limits.payTo}`);
  const value = BigInt(terms.amount);
  if (value > limits.maxAmount) throw new Error("The price is over the limit");
  if (!Number.isInteger(terms.maxTimeoutSeconds) || terms.maxTimeoutSeconds < 1 || terms.maxTimeoutSeconds > MAX_AUTHORIZATION_SECONDS) throw new Error(`The terms ask for an authorization of ${terms.maxTimeoutSeconds} seconds, and ${MAX_AUTHORIZATION_SECONDS} is the most`);
  const retrievalNonce = bytesToHex(crypto.getRandomValues(new Uint8Array(32)));
  const message = {
    from: getAddress(signer.address), to: getAddress(terms.payTo), value, validAfter: 0n,
    validBefore: BigInt(Math.floor(Date.now() / 1000) + terms.maxTimeoutSeconds), nonce: paymentNonce(canon, retrievalNonce),
  };
  const signature = await signer.signTypedData({
    domain: { name, version, chainId: limits.chainId, verifyingContract: getAddress(terms.asset) },
    types: TRANSFER_WITH_AUTHORIZATION, primaryType: "TransferWithAuthorization", message,
  } as never);
  const authorization = { ...message, value: value.toString(), validAfter: "0", validBefore: message.validBefore.toString() };
  const payload = { x402Version: 2 as const, ...(required.resource !== undefined && { resource: required.resource }), accepted: terms, payload: { signature, authorization } };
  return { payload, retrievalNonce, headers: { "PAYMENT-SIGNATURE": base64(JSON.stringify(payload)), "X-Canon-Retrieval-Nonce": retrievalNonce } };
}

/** The EIP-712 type that a payer of USDG signs. */
export const TRANSFER_WITH_AUTHORIZATION = {
  TransferWithAuthorization: [
    { name: "from", type: "address" }, { name: "to", type: "address" }, { name: "value", type: "uint256" }, { name: "validAfter", type: "uint256" },
    { name: "validBefore", type: "uint256" }, { name: "nonce", type: "bytes32" },
  ],
} as const;
