import { z } from "zod";
import { contentHash } from "./authority.js";
import { type CanonicalEnvelope, attestationSchema, payloadSchema } from "./envelope.js";
import { parseArchive } from "./register.js";
import { type CheckOptions, type VerificationResult, checkAttestation } from "./verify.js";

/**
 * Responses from before there were keepers. One signature was all they had, so whoever steals that key could make more of
 * them, with any date. That is why none counts unless it is on the list that two operators fixed at the changeover, and
 * why even then it is a record of what CANON sent, and never proof of a payment.
 */
export const LEGACY_VERSION = "canon/2";
export const legacyEnvelopeSchema = payloadSchema.extend({ schemaVersion: z.literal(LEGACY_VERSION), attestation: attestationSchema });
export const LEGACY_FORMAT = { schema: legacyEnvelopeSchema, version: "2" };

/** Whether an old response is intact and has this signer's signature. By itself, that shows nothing any more. */
export const checkLegacyAttestation = (envelope: unknown, signer: string, options: CheckOptions = {}): Promise<VerificationResult> => checkAttestation(envelope, signer, options, LEGACY_FORMAT);

export type ArchiveCheck = { status: "genuine record"; reason: string } | { status: "not on record"; reason: string };
/** `hash` is `terms.archive` of the operators' list that you trust. `text` can come from anyone. */
export async function verifyArchived(envelope: unknown, { text, hash }: { text: string; hash: string }): Promise<ArchiveCheck> {
  const no = (reason: string) => ({ status: "not on record", reason }) as const;
  if (contentHash(text) !== hash) return no("This is not the archive that the operators approved");
  const archive = parseArchive(text);
  const { attestation } = (envelope ?? {}) as Partial<CanonicalEnvelope>;
  const signer = String(attestation?.signer).toLowerCase();
  if (!archive.signers.includes(signer)) return no("Nobody whose responses are in the archive signed it");
  const checked = await checkLegacyAttestation(envelope, signer, { expectedChainId: archive.chainId });
  if (!checked.valid) return no(checked.reason ?? "It cannot be read");
  if (!archive.responses.includes(contentHash(attestation!.signature))) return no("It is not in the archive. Its signature alone shows nothing, because the key could have been stolen since");
  return { status: "genuine record", reason: "CANON sent this response before the changeover. This does not show that anyone paid for it" };
}
