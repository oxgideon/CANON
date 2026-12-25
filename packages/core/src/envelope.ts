import { z } from "zod";

export const SCHEMA_VERSION = "canon/3";
/** The REST path names the operation. MCP tools use the same value, so one answer looks the same over both. */
export const ENDPOINT_PATHS = ["/v1/normalize", "/v1/quote", "/v1/dex/liquidity", "/v1/wallet/state", "/v1/tx/decode"] as const;
export type EndpointPath = (typeof ENDPOINT_PATHS)[number];

const ZERO_32 = `0x${"0".repeat(64)}`;
const bytes32 = z.string().regex(/^0x[0-9a-f]{64}$/, "expected 0x-prefixed lowercase 32-byte hex");
const address = z.string().regex(/^0x[0-9a-fA-F]{40}$/, "expected an address");
const isoTime = z.iso.datetime({ precision: 3 });
/** The signature covers whole seconds, so nothing finer may be written: it would look signed without being so. */
const isoSeconds = z.iso.datetime({ precision: 0 });
const paymentHash = bytes32.refine((v) => v !== ZERO_32, "use null, not an all-zero hash").nullable();

/** inline: the caller supplied the document, so CANON did not retrieve it. */
export const SOURCE_KINDS = ["web", "onchain", "inline"] as const;
export type SourceKind = (typeof SOURCE_KINDS)[number];

export const sourceSchema = z.strictObject({
  name: z.string(),
  type: z.enum(SOURCE_KINDS),
  /** lookup: used only to find a data source. It does not affect freshness. */
  role: z.enum(["data", "lookup"]),
  /** Where the data came from. Credentials are never included. */
  locator: z.string().nullable(),
  fetchedAt: isoTime,
  /** When the source says the data was true, or null if it does not say. */
  observedAt: isoTime.nullable(),
  /** How old this source's data may be before it counts as stale. */
  maxAgeSeconds: z.int().positive(),
  latencyMs: z.int().nonnegative(),
  blockNumber: z.string().regex(/^\d+$/).nullable(),
  /** keccak256 of the raw bytes, for sources that return a document. */
  contentHash: bytes32.nullable(),
});
export type Source = z.infer<typeof sourceSchema>;

export const warningSchema = z.strictObject({ code: z.string(), message: z.string(), field: z.string().nullable() });
export type Warning = z.infer<typeof warningSchema>;

export const validationSchema = z.strictObject({
  status: z.enum(["passed", "passed_with_warnings"]),
  /** Checks that ran and passed. A failed check returns an error, never an envelope. */
  checks: z.array(z.string()),
  warnings: z.array(warningSchema),
});

export const attestationSchema = z.strictObject({
  chainId: z.int().positive(),
  signer: address,
  /** keccak256 of the RFC 8785 form of every field outside `attestation`. */
  payloadHash: bytes32,
  nonce: bytes32,
  /** The confirmed USDG payment. Null means that no payment was taken. */
  paymentTransactionHash: paymentHash,
  /** The payer's EIP-3009 nonce. One transaction can hold several payments, and this says which one. */
  paymentAuthorizationNonce: paymentHash,
  issuedAt: isoSeconds,
  expiresAt: isoSeconds,
  signature: z.string().regex(/^0x[0-9a-f]{130}$/),
});
export type Attestation = z.infer<typeof attestationSchema>;

export const payloadSchema = z.strictObject({
  schemaVersion: z.literal(SCHEMA_VERSION),
  endpoint: z.enum(ENDPOINT_PATHS),
  /** The type shared by all `sources`, or "mixed". */
  sourceType: z.enum([...SOURCE_KINDS, "mixed"]),
  /** The request this answers, so a response cannot be passed off as the answer to a different question. */
  request: z.record(z.string(), z.unknown()),
  sources: z.array(sourceSchema).min(1),
  /** These three describe the limiting data source; see `assessFreshness`. */
  observedAt: isoTime.nullable(),
  maxAgeSeconds: z.int().positive(),
  isStale: z.boolean(),
  data: z.record(z.string(), z.unknown()),
  validation: validationSchema,
});
export type CanonicalPayload = z.infer<typeof payloadSchema>;

export const envelopeSchema = payloadSchema.extend({ attestation: attestationSchema });
export type CanonicalEnvelope = z.infer<typeof envelopeSchema>;

/** Source clocks can run a little ahead of ours. Anything further ahead is not a usable time. */
export const MAX_CLOCK_SKEW_SECONDS = 300;

export interface Freshness {
  observedAt: string | null;
  maxAgeSeconds: number;
  isStale: boolean;
}

/**
 * Freshness of a response, computed only from its signed `sources`, so anyone can repeat it.
 *
 * Only `data` sources count, for the times compared and for `asOf` alike. A source is stale if it gives no time or is
 * older than its own limit, and the response is stale if any of them is. `observedAt` and `maxAgeSeconds` are those of
 * the limiting source: the first with no time, or else the first to go stale. That makes the response stale exactly
 * when `observedAt` is null or `observedAt + maxAgeSeconds` is before `asOf`.
 *
 * `asOf` defaults to the latest `fetchedAt` of the data sources. Pass the current time to ask whether it is stale now.
 */
export function assessFreshness(sources: Source[], asOf?: Date): Freshness {
  const data = sources.filter((source) => source.role === "data");
  if (!data.length) throw new TypeError("a response needs at least one data source");
  const deadline = (s: Source) => (s.observedAt === null ? Number.NEGATIVE_INFINITY : Date.parse(s.observedAt) + s.maxAgeSeconds * 1000);
  const { observedAt, maxAgeSeconds } = data.reduce((a, b) => (deadline(b) < deadline(a) ? b : a));
  const at = asOf?.getTime() ?? Math.max(...data.map((s) => Date.parse(s.fetchedAt)));
  return { observedAt, maxAgeSeconds, isStale: observedAt === null || at > Date.parse(observedAt) + maxAgeSeconds * 1000 };
}

/** Describes every entry of `sources`, lookups included. */
export function sourceTypeOf(sources: Source[]): CanonicalPayload["sourceType"] {
  const [first, ...rest] = new Set(sources.map((source) => source.type));
  if (!first) throw new TypeError("a response needs at least one source");
  return rest.length ? "mixed" : first;
}

export const datedInFuture = (source: Source): boolean =>
  source.observedAt !== null && Date.parse(source.observedAt) > Date.parse(source.fetchedAt) + MAX_CLOCK_SKEW_SECONDS * 1000;

/** Null if the summary fields follow from `sources`, or else what does not. */
export function inconsistency(payload: CanonicalPayload): string | null {
  const { sources, sourceType, validation } = payload;
  if (!sources.some((s) => s.role === "data")) return "no source is marked as data";
  if (sourceTypeOf(sources) !== sourceType) return "sourceType does not describe sources";
  if (sources.some(datedInFuture)) return "a source claims a time in the future";
  const expected = assessFreshness(sources);
  if (payload.observedAt !== expected.observedAt || payload.maxAgeSeconds !== expected.maxAgeSeconds || payload.isStale !== expected.isStale)
    return "observedAt, maxAgeSeconds or isStale does not follow from sources";
  if ((validation.status === "passed") !== (validation.warnings.length === 0)) return "validation status does not match its warnings";
  return null;
}

/** What a handler produces. The rest of the payload is derived from it. */
export interface HandlerResult {
  request: Record<string, unknown>;
  sources: Source[];
  data: Record<string, unknown>;
  checks: string[];
  warnings: Warning[];
}
