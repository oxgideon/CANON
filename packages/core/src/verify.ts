import { type Hex, isAddressEqual, keccak256, recoverTypedDataAddress, stringToHex } from "viem";
import { type CanonicalEnvelope, type UnsignedEnvelope, envelopeSchema } from "./envelope.js";
import { canonicalJson } from "./json.js";

export type { CanonicalEnvelope } from "./envelope.js";

/** The registry contract recomputes this same type, so changes here must be mirrored there. */
export const PAYLOAD_TYPES = {
  CanonicalPayload: [
    { name: "payloadHash", type: "bytes32" },
    { name: "nonce", type: "bytes32" },
    { name: "kind", type: "string" },
    { name: "issuedAt", type: "uint64" },
    { name: "expiresAt", type: "uint64" },
  ],
} as const;

export const payloadDomain = (chainId: number) => ({ name: "CANON", version: "1", chainId }) as const;

export const unixSeconds = (iso: string): bigint => BigInt(Math.floor(Date.parse(iso) / 1000));

export function hashPayload(unsigned: UnsignedEnvelope): Hex {
  return keccak256(stringToHex(canonicalJson(unsigned)));
}

export function payloadTypedData(
  envelope: Pick<CanonicalEnvelope, "chainId" | "nonce" | "kind" | "issuedAt" | "expiresAt" | "payloadHash">,
) {
  return {
    domain: payloadDomain(envelope.chainId),
    types: PAYLOAD_TYPES,
    primaryType: "CanonicalPayload",
    message: {
      payloadHash: envelope.payloadHash as Hex,
      nonce: envelope.nonce as Hex,
      kind: envelope.kind,
      issuedAt: unixSeconds(envelope.issuedAt),
      expiresAt: unixSeconds(envelope.expiresAt),
    },
  } as const;
}

export interface VerificationResult {
  /** True only if the envelope is intact and was signed by `expectedSigner`. Says nothing about age. */
  valid: boolean;
  /** Past its `expiresAt`: still authentic, but not to be acted on as current. */
  expired: boolean;
  recoveredSigner: string | null;
  computedPayloadHash: string | null;
  checks: { schema: boolean; payloadHash: boolean; signature: boolean; signer: boolean };
  reason: string | null;
}

const HALF_ORDER = 0x7fffffffffffffffffffffffffffffff5d576e7357a4501ddfe92f46681b20a0n;

/**
 * Verifies an envelope offline. `expectedSigner` must come from somewhere you trust (your configuration,
 * or CanonRegistry), never from the envelope being checked.
 */
export async function verifyCanonicalEnvelope(
  envelope: unknown,
  expectedSigner: string,
  options: { now?: Date; expectedChainId?: number } = {},
): Promise<VerificationResult> {
  const result: VerificationResult = {
    valid: false,
    expired: false,
    recoveredSigner: null,
    computedPayloadHash: null,
    checks: { schema: false, payloadHash: false, signature: false, signer: false },
    reason: null,
  };
  const fail = (reason: string) => ({ ...result, reason });

  const parsed = envelopeSchema.safeParse(envelope);
  if (!parsed.success) {
    const issue = parsed.error.issues[0];
    return fail(`Malformed envelope at ${issue?.path.join(".") || "root"}: ${issue?.message}`);
  }
  // Hash what was received, not the parser's copy, so nothing can be dropped before hashing.
  const { payloadHash, signature, ...unsigned } = envelope as CanonicalEnvelope;
  result.expired = Date.parse(unsigned.expiresAt) < (options.now ?? new Date()).getTime();
  if (options.expectedChainId !== undefined && unsigned.chainId !== options.expectedChainId)
    return fail(`Envelope is for chain ${unsigned.chainId}, expected ${options.expectedChainId}`);
  result.checks.schema = true;

  try {
    result.computedPayloadHash = hashPayload(unsigned);
  } catch (error) {
    return fail(`Payload cannot be canonicalized: ${(error as Error).message}`);
  }
  if (result.computedPayloadHash !== payloadHash) return fail("Payload hash does not match the envelope contents");
  result.checks.payloadHash = true;

  try {
    // Rejecting the malleable high-s twin keeps one valid signature per payload, as the contract does.
    if (BigInt(`0x${signature.value.slice(66, 130)}`) > HALF_ORDER) return fail("Signature is not in canonical form");
    result.recoveredSigner = await recoverTypedDataAddress({
      ...payloadTypedData({ ...unsigned, payloadHash }),
      signature: signature.value as Hex,
    });
  } catch {
    return fail("Signature is not recoverable");
  }
  result.checks.signature = true;

  try {
    result.checks.signer =
      isAddressEqual(result.recoveredSigner as Hex, expectedSigner as Hex) &&
      isAddressEqual(unsigned.signer as Hex, expectedSigner as Hex);
  } catch {
    return fail("Expected signer is not a valid address");
  }
  if (!result.checks.signer) return fail(`Signed by ${result.recoveredSigner}, expected ${expectedSigner}`);
  result.valid = true;
  return result;
}

/** Rejects envelopes already seen. Keeps each nonce only until its envelope expires. */
export class ReplayGuard {
  readonly #seen = new Map<string, number>();

  /** Returns true the first time an unexpired envelope is presented, false for repeats and expired ones. */
  accept(envelope: Pick<CanonicalEnvelope, "nonce" | "signer" | "expiresAt">, now = Date.now()): boolean {
    for (const [key, expiry] of this.#seen) if (expiry < now) this.#seen.delete(key);
    const expiry = Date.parse(envelope.expiresAt);
    const key = `${envelope.signer.toLowerCase()}:${envelope.nonce}`;
    if (!(expiry >= now) || this.#seen.has(key)) return false;
    this.#seen.set(key, expiry);
    return true;
  }
}
