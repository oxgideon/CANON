import { type Hex, isAddressEqual, keccak256, recoverTypedDataAddress, stringToHex, zeroHash } from "viem";
import { type Attestation, type CanonicalEnvelope, type CanonicalPayload, assessFreshness, attestationSchema, envelopeSchema, inconsistency } from "./envelope.js";
import { canonicalJson } from "./json.js";

export type { CanonicalEnvelope } from "./envelope.js";

/** CanonRegistry hashes this same type, under the domain of `canon/2`. So its `verifyAttestation` knows only those: see legacy.ts. */
export const ATTESTATION_TYPES = {
  CanonAttestation: [
    { name: "payloadHash", type: "bytes32" },
    { name: "endpoint", type: "string" },
    { name: "nonce", type: "bytes32" },
    { name: "paymentTransactionHash", type: "bytes32" },
    { name: "paymentAuthorizationNonce", type: "bytes32" },
    { name: "issuedAt", type: "uint64" },
    { name: "expiresAt", type: "uint64" },
  ],
} as const;

export const attestationDomain = (chainId: number) => ({ name: "CANON", version: "3", chainId }) as const;

export const unixSeconds = (iso: string): bigint => BigInt(Math.floor(Date.parse(iso) / 1000));

export function hashPayload(payload: CanonicalPayload): Hex {
  return keccak256(stringToHex(canonicalJson(payload)));
}

/** No payment is null in JSON and zero in the signed message. */
export function attestationTypedData(endpoint: string, attestation: Omit<Attestation, "signature">, domain: { name: string; version: string; chainId: number } = attestationDomain(attestation.chainId)) {
  return {
    domain,
    types: ATTESTATION_TYPES,
    primaryType: "CanonAttestation",
    message: {
      payloadHash: attestation.payloadHash as Hex,
      endpoint,
      nonce: attestation.nonce as Hex,
      paymentTransactionHash: (attestation.paymentTransactionHash ?? zeroHash) as Hex,
      paymentAuthorizationNonce: (attestation.paymentAuthorizationNonce ?? zeroHash) as Hex,
      issuedAt: unixSeconds(attestation.issuedAt),
      expiresAt: unixSeconds(attestation.expiresAt),
    },
  } as const;
}

export interface VerificationResult {
  /** True only if the envelope is intact and was signed by `expectedSigner`. Says nothing about age. */
  valid: boolean;
  /** Past its `expiresAt`: still authentic, but not to be acted on as current. */
  expired: boolean;
  /** Whether the data is too old now, as opposed to `isStale`, which describes when it was fetched. */
  staleNow: boolean;
  recoveredSigner: string | null;
  computedPayloadHash: string | null;
  checks: { schema: boolean; payloadHash: boolean; consistency: boolean; signature: boolean; signer: boolean };
  reason: string | null;
}

const HALF_ORDER = 0x7fffffffffffffffffffffffffffffff5d576e7357a4501ddfe92f46681b20a0n;

/**
 * Verifies the answer to a call that nobody paid for, offline. `expectedSigner` must come from somewhere you trust, never
 * from the envelope being checked. An answer that names a payment is refused, because no signature of the API can show
 * that anyone paid: check that one with `verifyPaidResponse`. You know which of the two you asked for.
 */
export async function verifyCanonicalEnvelope(envelope: unknown, expectedSigner: string, options: CheckOptions = {}): Promise<VerificationResult> {
  const result = await checkAttestation(envelope, expectedSigner, options);
  if (!result.valid || (envelope as CanonicalEnvelope).attestation.paymentTransactionHash === null) return result;
  return { ...result, valid: false, reason: "This response names a payment, and its signature alone does not prove one. Check it with verifyPaidResponse" };
}

export interface CheckOptions {
  now?: Date;
  expectedChainId?: number;
}
/** Another format than the current one: see legacy.ts. */
export interface Format {
  schema: { safeParse(value: unknown): { success: true } | { success: false; error: { issues: { path: PropertyKey[]; message: string }[] } } };
  version: string;
}

/**
 * Whether an envelope is intact, and `expectedSigner` signed it. This is one step of checking a paid response, and shows
 * nothing about the payment.
 */
export async function checkAttestation(envelope: unknown, expectedSigner: string, options: CheckOptions = {}, format: Format = { schema: envelopeSchema, version: "3" }): Promise<VerificationResult> {
  const now = options.now ?? new Date();
  const result: VerificationResult = {
    valid: false,
    expired: false,
    staleNow: true,
    recoveredSigner: null,
    computedPayloadHash: null,
    checks: { schema: false, payloadHash: false, consistency: false, signature: false, signer: false },
    reason: null,
  };
  const fail = (reason: string) => ({ ...result, reason });

  const parsed = format.schema.safeParse(envelope);
  if (!parsed.success) {
    const issue = parsed.error.issues[0];
    return fail(`Malformed envelope at ${issue?.path.join(".") || "root"}: ${issue?.message}`);
  }
  // Hash what was received, not the parser's copy, so nothing can be dropped before hashing.
  const { attestation, ...payload } = envelope as CanonicalEnvelope;
  if ((attestation.paymentTransactionHash === null) !== (attestation.paymentAuthorizationNonce === null))
    return fail("The two payment fields must both be set or both be null");
  if (Date.parse(attestation.expiresAt) <= Date.parse(attestation.issuedAt)) return fail("expiresAt is not after issuedAt");
  result.expired = Date.parse(attestation.expiresAt) < now.getTime();
  if (options.expectedChainId !== undefined && attestation.chainId !== options.expectedChainId)
    return fail(`Envelope is for chain ${attestation.chainId}, expected ${options.expectedChainId}`);
  result.checks.schema = true;

  try {
    result.computedPayloadHash = hashPayload(payload);
  } catch (error) {
    return fail(`Payload cannot be canonicalized: ${(error as Error).message}`);
  }
  if (result.computedPayloadHash !== attestation.payloadHash) return fail("Payload hash does not match the envelope contents");
  result.checks.payloadHash = true;

  const problem = inconsistency(payload);
  if (problem) return fail(`Inconsistent envelope: ${problem}`);
  result.checks.consistency = true;
  result.staleNow = assessFreshness(payload.sources, now).isStale;

  const { signature } = attestation;
  try {
    // Rejecting the malleable high-s twin keeps one valid signature per message, as the contract does.
    if (BigInt(`0x${signature.slice(66, 130)}`) > HALF_ORDER) return fail("Signature is not in canonical form");
    result.recoveredSigner = await recoverTypedDataAddress({ ...attestationTypedData(payload.endpoint, attestation, { ...attestationDomain(attestation.chainId), version: format.version }), signature: signature as Hex });
  } catch {
    return fail("Signature is not recoverable");
  }
  result.checks.signature = true;

  try {
    result.checks.signer =
      isAddressEqual(result.recoveredSigner as Hex, expectedSigner as Hex) &&
      isAddressEqual(attestation.signer as Hex, expectedSigner as Hex);
  } catch {
    return fail("Expected signer is not a valid address");
  }
  if (!result.checks.signer) return fail(`Signed by ${result.recoveredSigner}, expected ${expectedSigner}`);
  result.valid = true;
  return result;
}

/**
 * Checks, offline, the corrected attestation in a receipt. CANON signs one if a chain reorganization moved a payment to
 * another transaction after the response was signed. It repeats the envelope's attestation with the new transaction.
 * It is evidence about the payment only: the envelope itself does not change, and does not become valid for longer.
 */
export async function verifyCorrection(envelope: unknown, correction: unknown, expectedSigner: string): Promise<{ valid: boolean; paymentTransactionHash: string | null; reason: string | null }> {
  const fail = (reason: string) => ({ valid: false, paymentTransactionHash: null, reason });
  const original = await checkAttestation(envelope, expectedSigner);
  if (!original.valid) return fail(`The envelope is not valid: ${original.reason}`);
  const { attestation, endpoint } = envelope as CanonicalEnvelope;
  const parsed = attestationSchema.safeParse(correction);
  if (!parsed.success) return fail("Malformed correction");
  const { signature, paymentTransactionHash, ...rest } = parsed.data;
  if (attestation.paymentTransactionHash === null || paymentTransactionHash === null) return fail("Only the payment of a paid response can be corrected");
  if (paymentTransactionHash === attestation.paymentTransactionHash) return fail("The correction names the same transaction");
  for (const [name, value] of Object.entries(rest)) if (attestation[name as keyof Attestation] !== value) return fail(`The correction has a different ${name}`);
  if (BigInt(`0x${signature.slice(66, 130)}`) > HALF_ORDER) return fail("Signature is not in canonical form");
  const signer = await recoverTypedDataAddress({ ...attestationTypedData(endpoint, parsed.data), signature: signature as Hex }).catch(() => null);
  if (!signer || !isAddressEqual(signer, expectedSigner as Hex)) return fail(`Signed by ${signer}, expected ${expectedSigner}`);
  return { valid: true, paymentTransactionHash, reason: null };
}

/** Rejects envelopes already seen. Keeps each nonce only until its envelope expires. */
export class ReplayGuard {
  readonly #seen = new Map<string, number>();

  /** Returns true the first time an unexpired envelope is presented, false for repeats and expired ones. */
  accept({ attestation }: Pick<CanonicalEnvelope, "attestation">, now = Date.now()): boolean {
    for (const [key, expiry] of this.#seen) if (expiry < now) this.#seen.delete(key);
    const expiry = Date.parse(attestation.expiresAt);
    const key = `${attestation.signer.toLowerCase()}:${attestation.nonce}`;
    if (!(expiry >= now) || this.#seen.has(key)) return false;
    this.#seen.set(key, expiry);
    return true;
  }
}
