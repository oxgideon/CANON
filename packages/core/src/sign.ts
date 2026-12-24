import { type LocalAccount, bytesToHex } from "viem";
import {
  type CanonicalEnvelope,
  ENVELOPE_VERSION,
  type EnvelopeKind,
  type Freshness,
  type Source,
  type UnsignedEnvelope,
} from "./envelope.js";
import { hashPayload, payloadTypedData } from "./verify.js";

export interface EnvelopeInput {
  kind: EnvelopeKind;
  chainId: number;
  request: Record<string, unknown>;
  data: Record<string, unknown>;
  sources: Source[];
  freshness: Freshness;
  ttlSeconds: number;
  nonce?: string;
  now?: Date;
}

export function randomNonce(): string {
  return bytesToHex(crypto.getRandomValues(new Uint8Array(32)));
}

/** Omits undefined fields, which have no JSON form. */
export function definedFields(value: Record<string, unknown>): Record<string, unknown> {
  return Object.fromEntries(Object.entries(value).filter(([, v]) => v !== undefined));
}

export async function signEnvelope(input: EnvelopeInput, account: LocalAccount): Promise<CanonicalEnvelope> {
  const now = input.now ?? new Date();
  const unsigned: UnsignedEnvelope = {
    version: ENVELOPE_VERSION,
    kind: input.kind,
    chainId: input.chainId,
    request: definedFields(input.request),
    data: input.data,
    sources: input.sources,
    freshness: input.freshness,
    issuedAt: now.toISOString(),
    expiresAt: new Date(now.getTime() + input.ttlSeconds * 1000).toISOString(),
    nonce: input.nonce ?? randomNonce(),
    signer: account.address,
  };
  const payloadHash = hashPayload(unsigned);
  const value = await account.signTypedData(payloadTypedData({ ...unsigned, payloadHash }));
  return { ...unsigned, payloadHash, signature: { scheme: "eip712", value } };
}
