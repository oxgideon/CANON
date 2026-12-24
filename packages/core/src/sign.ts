import { type LocalAccount, bytesToHex } from "viem";
import type { Attestation, CanonicalEnvelope, CanonicalPayload } from "./envelope.js";
import { attestationTypedData, hashPayload } from "./verify.js";

export function randomNonce(): string {
  return bytesToHex(crypto.getRandomValues(new Uint8Array(32)));
}

export interface AttestationInput {
  chainId: number;
  nonce: string;
  ttlSeconds: number;
  /** The confirmed payment for this response, or null if none was taken. */
  payment: { transactionHash: string; authorizationNonce: string } | null;
  now?: Date;
}

const wholeSeconds = (ms: number) => `${new Date(ms).toISOString().slice(0, 19)}Z`;

export async function signEnvelope(payload: CanonicalPayload, input: AttestationInput, account: LocalAccount): Promise<CanonicalEnvelope> {
  const now = Math.floor((input.now?.getTime() ?? Date.now()) / 1000) * 1000;
  const unsigned: Omit<Attestation, "signature"> = {
    chainId: input.chainId,
    signer: account.address,
    payloadHash: hashPayload(payload),
    nonce: input.nonce,
    paymentTransactionHash: input.payment?.transactionHash.toLowerCase() ?? null,
    paymentAuthorizationNonce: input.payment?.authorizationNonce.toLowerCase() ?? null,
    issuedAt: wholeSeconds(now),
    expiresAt: wholeSeconds(now + input.ttlSeconds * 1000),
  };
  return { ...payload, attestation: await signAttestation(payload.endpoint, unsigned, account) };
}

export async function signAttestation(endpoint: string, unsigned: Omit<Attestation, "signature">, account: LocalAccount): Promise<Attestation> {
  return { ...unsigned, signature: await account.signTypedData(attestationTypedData(endpoint, unsigned)) };
}
