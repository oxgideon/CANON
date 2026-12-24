import { z } from "zod";

export const ENVELOPE_VERSION = "canon/1";
export const ENVELOPE_KINDS = ["normalize", "stock.quote", "dex.liquidity", "wallet.state", "tx.decode"] as const;
export type EnvelopeKind = (typeof ENVELOPE_KINDS)[number];

const bytes32 = z.string().regex(/^0x[0-9a-f]{64}$/, "expected 0x-prefixed lowercase 32-byte hex");
const address = z.string().regex(/^0x[0-9a-fA-F]{40}$/, "expected an address");
const isoTime = z.iso.datetime({ precision: 3 });

export const sourceSchema = z.strictObject({
  name: z.string(),
  type: z.enum(["inline", "http", "chain"]),
  /** Where the data came from. Credentials are never included. */
  locator: z.string().nullable(),
  fetchedAt: isoTime,
  /** When the source says the data was true, or null if it does not say. */
  observedAt: isoTime.nullable(),
  latencyMs: z.int().nonnegative(),
  blockNumber: z.string().nullable(),
  /** keccak256 of the raw bytes, for sources that return a document. */
  contentHash: bytes32.nullable(),
});
export type Source = z.infer<typeof sourceSchema>;

export const freshnessSchema = z.strictObject({
  status: z.enum(["fresh", "stale", "unknown"]),
  observedAt: isoTime.nullable(),
  ageSeconds: z.int().nullable(),
  maxAgeSeconds: z.int().positive(),
});
export type Freshness = z.infer<typeof freshnessSchema>;

export const signatureSchema = z.strictObject({
  scheme: z.literal("eip712"),
  value: z.string().regex(/^0x[0-9a-f]{130}$/),
});

export const envelopeSchema = z.strictObject({
  version: z.literal(ENVELOPE_VERSION),
  kind: z.enum(ENVELOPE_KINDS),
  chainId: z.int().positive(),
  /** The request this answers, so a response cannot be passed off as the answer to a different question. */
  request: z.record(z.string(), z.unknown()),
  data: z.record(z.string(), z.unknown()),
  sources: z.array(sourceSchema).min(1),
  freshness: freshnessSchema,
  issuedAt: isoTime,
  expiresAt: isoTime,
  nonce: bytes32,
  signer: address,
  /** keccak256 of the RFC 8785 form of every field above. */
  payloadHash: bytes32,
  signature: signatureSchema,
});
export type CanonicalEnvelope = z.infer<typeof envelopeSchema>;
export type UnsignedEnvelope = Omit<CanonicalEnvelope, "payloadHash" | "signature">;

export function assessFreshness(observedAt: Date | null, maxAgeSeconds: number, now: Date): Freshness {
  if (!observedAt) return { status: "unknown", observedAt: null, ageSeconds: null, maxAgeSeconds };
  // Block and provider clocks can run slightly ahead of ours.
  const ageSeconds = Math.max(0, Math.floor((now.getTime() - observedAt.getTime()) / 1000));
  return {
    status: ageSeconds > maxAgeSeconds ? "stale" : "fresh",
    observedAt: observedAt.toISOString(),
    ageSeconds,
    maxAgeSeconds,
  };
}
