import { readFileSync } from "node:fs";
import { hashTypedData, zeroHash } from "viem";
import { privateKeyToAccount } from "viem/accounts";
import { beforeAll, describe, expect, it } from "vitest";
import {
  type CanonicalEnvelope, type CanonicalPayload, type HandlerResult, type Source, assessFreshness, attestationSchema, envelopeSchema, sourceSchema, sourceTypeOf,
  validationSchema, warningSchema,
} from "../src/envelope.js";
import { buildPayload } from "../src/payload.js";
import { signAttestation, signEnvelope } from "../src/sign.js";
import { ReplayGuard, attestationTypedData, checkAttestation, hashPayload, verifyCanonicalEnvelope, verifyCorrection } from "../src/verify.js";
import { contentHash } from "../src/authority.js";
import { canonicalJson } from "../src/json.js";
import { LEGACY_VERSION, checkLegacyAttestation, verifyArchived } from "../src/legacy.js";

const account = privateKeyToAccount(`0x${"11".repeat(32)}`);
const other = privateKeyToAccount(`0x${"22".repeat(32)}`);
const word = (byte: string) => `0x${byte.repeat(32)}`;
const now = new Date("2026-01-02T03:04:05.678Z");
const payment = { transactionHash: word("cd"), authorizationNonce: word("ef") };

const source = (change: Partial<Source> = {}): Source => ({
  name: "Chainlink Data Feed", type: "onchain", role: "data", locator: "https://robinhoodchain.blockscout.com/address/0x6B22A786bAa607d76728168703a39Ea9C99f2cD0",
  fetchedAt: "2026-01-02T03:04:05.678Z", observedAt: "2026-01-02T03:04:00.000Z", maxAgeSeconds: 86_400, latencyMs: 12, blockNumber: "7", contentHash: null, ...change,
});
const amount = { decimal: "1.5", units: "15", decimals: 1 };
const quote = (change: Partial<HandlerResult> = {}): CanonicalPayload =>
  buildPayload("/v1/quote", {
    request: { symbol: "AAPL", source: "auto", skipped: undefined }, sources: [source()], checks: ["price_positive"], warnings: [],
    data: {
      symbol: "AAPL", currency: "USD", price: amount, basis: "per_token", provider: "chainlink", feed: "0x6B22A786bAa607d76728168703a39Ea9C99f2cD0",
      feedDescription: "Robinhood AAPL / USD", roundId: "1", token: "0xaF3D76f1834A1d425780943C99Ea8A608f8a93f9", uiMultiplier: null,
    }, ...change,
  });
const sign = (payload: CanonicalPayload, paid: typeof payment | null = payment, key = account) =>
  signEnvelope(payload, { chainId: 4663, nonce: word("ab"), ttlSeconds: 300, payment: paid, now }, key);
const check = (value: unknown, signer: string = account.address) => checkAttestation(value, signer, { now });
const digestOf = ({ endpoint, attestation }: CanonicalEnvelope) => hashTypedData(attestationTypedData(endpoint, attestation) as never);

describe("envelope verification", () => {
  let envelope: CanonicalEnvelope;
  let free: CanonicalEnvelope;
  beforeAll(async () => {
    envelope = await sign(quote({ sources: [source(), source({ name: "directory", role: "lookup", contentHash: word("77") })], warnings: [{ code: "w", message: "m", field: null }] }));
    free = await sign(quote(), null);
  });

  it("accepts a correction only if nothing but the transaction differs and the same signer signed it", async () => {
    const { signature: _, ...unsigned } = envelope.attestation;
    const correct = (change: object, key = account, endpoint = envelope.endpoint) => signAttestation(endpoint, { ...unsigned, paymentTransactionHash: word("99"), ...change }, key);
    const verdict = async (value: unknown, of: unknown = envelope) => (await verifyCorrection(of, value, account.address)).reason;
    expect(await verifyCorrection(envelope, await correct({}), account.address)).toEqual({ valid: true, paymentTransactionHash: word("99"), reason: null });
    expect(await verdict(await correct({}, other))).toMatch(/Signed by/);
    expect(await verdict(await correct({}, account, "/v1/dex/liquidity"))).toMatch(/Signed by/);
    expect(await verdict(await correct({ paymentTransactionHash: unsigned.paymentTransactionHash }))).toMatch(/same transaction/);
    expect(await verdict(await correct({ paymentTransactionHash: null, paymentAuthorizationNonce: null }))).toMatch(/Only the payment of a paid response/);
    for (const change of [{ expiresAt: "2030-01-01T00:00:00Z" }, { nonce: word("01") }, { payloadHash: word("02") }, { paymentAuthorizationNonce: word("03") }, { chainId: 1 }])
      expect(await verdict(await correct(change))).toMatch(new RegExp(`different ${Object.keys(change)[0]}`));
    expect(await verdict({ ...(await correct({})), extra: 1 })).toMatch(/Malformed/);
    expect(await verdict(await correct({}), free)).toMatch(/Only the payment of a paid response/);
    expect(await verdict(await correct({}), { ...envelope, data: {} })).toMatch(/not valid/);
  });
  it("accepts paid and free envelopes, before and after a JSON round trip with reordered keys", async () => {
    for (const e of [envelope, free]) {
      expect(await check(e)).toMatchObject({ valid: true, expired: false, reason: null });
      expect((await check(Object.fromEntries(Object.entries(JSON.parse(JSON.stringify(e))).reverse()))).valid).toBe(true);
    }
    expect(free.attestation).toMatchObject({ paymentTransactionHash: null, paymentAuthorizationNonce: null });
  });

  // Checks thousands of signatures, which can take longer than 5 seconds next to other suites.
  it("rejects a change to any field, nested ones included, even if the attacker recomputes the hash", { timeout: 30_000 }, async () => {
    // Visits every leaf, so a field added later is covered without editing this test.
    const leaves: (string | number)[][] = [];
    const visit = (value: unknown, path: (string | number)[]) => {
      if (typeof value === "object" && value !== null && Object.keys(value).length) for (const key of Object.keys(value)) visit((value as never)[key], [...path, Array.isArray(value) ? Number(key) : key]);
      else leaves.push(path);
    };
    visit(envelope, []);
    const paths = leaves.map((p) => p.join("."));
    for (const key of Object.keys(sourceSchema.shape)) expect(paths).toContain(`sources.0.${key}`);
    for (const key of Object.keys(attestationSchema.shape)) expect(paths).toContain(`attestation.${key}`);
    const alternatives: unknown[] = [null, "x", 1, 2, 3, true, false, "web", "inline", "lookup", "data", "passed", "/v1/normalize", "mixed", "8", word("99"), other.address, "2026-01-02T03:04:04.000Z", "2026-01-02T03:04:04Z", "2026-01-02T03:09:06Z"];
    for (const path of leaves) {
      let tried = 0;
      for (const alternative of alternatives) {
        const forged = structuredClone(envelope) as any;
        let target = forged;
        for (const key of path.slice(0, -1)) target = target[key];
        const last = path.at(-1) as string;
        if (target[last] === alternative) continue;
        target[last] = alternative;
        expect((await check(forged)).valid, `${path.join(".")} = ${alternative}`).toBe(false);
        const { attestation, ...payload } = forged;
        if (path[0] !== "attestation") expect((await check({ ...payload, attestation: { ...attestation, payloadHash: hashPayload(payload) } })).valid, path.join(".")).toBe(false);
        tried++;
      }
      expect(tried).toBeGreaterThan(10);
    }
  });

  it("covers the payment fields with the signature itself", async () => {
    for (const change of [{ paymentTransactionHash: word("01") }, { paymentAuthorizationNonce: word("01") }, { paymentTransactionHash: null, paymentAuthorizationNonce: null }]) {
      const result = await check({ ...envelope, attestation: { ...envelope.attestation, ...change } });
      expect(result).toMatchObject({ valid: false, checks: { payloadHash: true, signer: false } });
    }
    const claimed = await check({ ...free, attestation: { ...free.attestation, paymentTransactionHash: word("cd"), paymentAuthorizationNonce: word("ef") } });
    expect(claimed).toMatchObject({ valid: false, checks: { payloadHash: true, signer: false } });
  });

  it("refuses half a payment and an all-zero hash, which would sign the same as null", async () => {
    for (const change of [{ paymentTransactionHash: null }, { paymentAuthorizationNonce: null }])
      expect((await check({ ...envelope, attestation: { ...envelope.attestation, ...change } })).reason).toMatch(/both be set/);
    const zero = { ...free, attestation: { ...free.attestation, paymentTransactionHash: zeroHash, paymentAuthorizationNonce: zeroHash } };
    expect(digestOf(zero)).toBe(digestOf(free));
    expect(await check(zero)).toMatchObject({ valid: false, checks: { schema: false } });
  });

  it("refuses times finer than the whole seconds that are signed", async () => {
    const finer = { ...envelope, attestation: { ...envelope.attestation, issuedAt: "2026-01-02T03:04:05.001Z" } };
    expect(digestOf(finer)).toBe(digestOf(envelope));
    expect(await check(finer)).toMatchObject({ valid: false, checks: { schema: false } });
    expect(envelope.attestation).toMatchObject({ issuedAt: "2026-01-02T03:04:05Z", expiresAt: "2026-01-02T03:09:05Z" });
  });

  it("gives the payload one hash, whoever signs it and whether or not it is paid", async () => {
    const payload = quote();
    const signed = [await sign(payload), await sign(payload, null), await sign(payload, payment, other)];
    expect(new Set(signed.map((e) => e.attestation.payloadHash))).toEqual(new Set([hashPayload(payload)]));
    expect(new Set(signed.map((e) => e.attestation.signature)).size).toBe(3);
  });

  it("rejects added fields, wrong signers and substituted signatures", async () => {
    expect((await check({ ...envelope, extra: 1 })).checks.schema).toBe(false);
    expect((await check({ ...envelope, attestation: { ...envelope.attestation, extra: 1 } })).checks.schema).toBe(false);
    expect((await check({ ...envelope, sources: [{ ...envelope.sources[0], extra: 1 }] })).checks.schema).toBe(false);
    expect((await check(envelope, other.address)).checks).toMatchObject({ signature: true, signer: false });
    expect((await check(envelope, "nonsense")).valid).toBe(false);
    expect((await check(null)).valid).toBe(false);
    expect((await check({ ...envelope, attestation: { ...envelope.attestation, signature: `0x${"00".repeat(65)}` } })).valid).toBe(false);
  });
  it("rejects a payload hidden under __proto__", async () => {
    const smuggled = JSON.parse(JSON.stringify(envelope).replace('"data":{', '"data":{"__proto__":{"x":"y"},'));
    expect((await check(smuggled)).valid).toBe(false);
  });
  it("rejects the malleable twin of a valid signature", async () => {
    const n = 0xfffffffffffffffffffffffffffffffebaaedce6af48a03bbfd25e8cd0364141n;
    const sig = envelope.attestation.signature;
    const s = (n - BigInt(`0x${sig.slice(66, 130)}`)).toString(16).padStart(64, "0");
    const twin = { ...envelope, attestation: { ...envelope.attestation, signature: sig.slice(0, 66) + s + (sig.slice(130) === "1b" ? "1c" : "1b") } };
    expect((await check(twin)).reason).toMatch(/canonical form/);
  });
  it("reports expiry separately from authenticity, and checks the chain when asked", async () => {
    const later = await checkAttestation(envelope, account.address, { now: new Date(now.getTime() + 301_000) });
    expect(later).toMatchObject({ valid: true, expired: true });
    expect((await checkAttestation(envelope, account.address, { now, expectedChainId: 1 })).valid).toBe(false);
  });
  it("takes no signature for a payment: a response that names one is refused, however well it is signed", async () => {
    expect(await verifyCanonicalEnvelope(free, account.address, { now })).toMatchObject({ valid: true, reason: null });
    expect(await verifyCanonicalEnvelope(envelope, account.address, { now })).toMatchObject({ valid: false, checks: { signature: true, signer: true }, reason: expect.stringMatching(/its signature alone does not prove one/) });
  });
  it("detects replays", () => {
    const guard = new ReplayGuard();
    expect(guard.accept(envelope, now.getTime())).toBe(true);
    expect(guard.accept(envelope, now.getTime())).toBe(false);
    expect(new ReplayGuard().accept(envelope, now.getTime() + 301_000)).toBe(false);
  });
  it("refuses to build data that does not fit the published schema", () => {
    expect(() => quote({ data: { symbol: "AAPL" } })).toThrow(/published schema/);
    expect(() => quote({ sources: [] })).toThrow();
  });
});

describe("freshness", () => {
  const at = (seconds: number) => new Date(Date.UTC(2026, 0, 1) + seconds * 1000).toISOString();
  const data = (observed: number | null, maxAgeSeconds: number, fetched = 60) => source({ observedAt: observed === null ? null : at(observed), maxAgeSeconds, fetchedAt: at(fetched) });
  const lookup = (observed: number | null, maxAgeSeconds: number, fetched: number) => ({ ...data(observed, maxAgeSeconds, fetched), role: "lookup" as const });

  it("is fresh up to and including the limit", () => {
    expect(assessFreshness([data(0, 60)])).toEqual({ observedAt: at(0), maxAgeSeconds: 60, isStale: false });
    expect(assessFreshness([data(-1, 60)]).isStale).toBe(true);
  });
  it("takes asOf from data sources only: a later lookup cannot make fresh data stale", () => {
    const fresh = data(0, 60, 60);
    for (const sources of [[fresh, lookup(0, 60, 100_000)], [lookup(0, 60, 100_000), fresh]])
      expect(assessFreshness(sources)).toEqual({ observedAt: at(0), maxAgeSeconds: 60, isStale: false });
    // The same time on a data source does count.
    expect(assessFreshness([fresh, data(100_000, 60, 100_000)]).isStale).toBe(true);
  });
  it("ignores the age of a lookup, and one with no time", () => {
    for (const extra of [lookup(null, 1, 60), lookup(-1_000_000, 1, 60)]) expect(assessFreshness([extra, data(30, 60)])).toEqual({ observedAt: at(30), maxAgeSeconds: 60, isStale: false });
  });
  it("treats a data source with no time as stale, wherever it is in the list", () => {
    const missing = data(null, 500);
    for (const sources of [[missing], [missing, data(60, 60)], [data(60, 60), missing], [data(0, 1), missing]])
      expect(assessFreshness(sources)).toEqual({ observedAt: null, maxAgeSeconds: 500, isStale: true });
  });
  it("reports the source that goes stale first, not the oldest", () => {
    expect(assessFreshness([data(0, 1000), data(50, 20)])).toEqual({ observedAt: at(50), maxAgeSeconds: 20, isStale: false });
    expect(assessFreshness([data(0, 70), data(50, 20)])).toMatchObject({ observedAt: at(0), maxAgeSeconds: 70 });
  });
  it("agrees with checking every data source, in any mixture", () => {
    let seed = 7;
    const random = (n: number) => (seed = (seed * 48_271) % 2_147_483_647) % n;
    let stale = 0;
    for (let i = 0; i < 20_000; i++) {
      const sources = Array.from({ length: 1 + random(4) }, (_, k) => {
        const observed = random(12) === 0 ? null : random(100);
        return k > 0 && random(3) === 0 ? lookup(observed, 1 + random(100), random(500)) : { ...data(observed, 1 + random(100), 90 + random(30)), type: (["web", "onchain", "inline"] as const)[random(3)]! };
      });
      const counted = sources.filter((s) => s.role === "data");
      const asOf = Math.max(...counted.map((s) => Date.parse(s.fetchedAt)));
      const expected = counted.some((s) => s.observedAt === null || asOf > Date.parse(s.observedAt) + s.maxAgeSeconds * 1000);
      const result = assessFreshness(sources);
      if (result.isStale !== expected) throw new Error(JSON.stringify(sources));
      // What a consumer can do with the three top-level fields and asOf alone.
      if (result.isStale !== (result.observedAt === null || asOf > Date.parse(result.observedAt) + result.maxAgeSeconds * 1000)) throw new Error("not recomputable");
      stale += Number(result.isStale);
    }
    expect(stale).toBeGreaterThan(2000);
    expect(stale).toBeLessThan(18_000);
  });
  it("refuses a response made only of lookups", () => expect(() => assessFreshness([lookup(0, 1, 1)])).toThrow());

  it("describes mixed sources, lookups included", async () => {
    const [web, chain] = [source({ type: "web" }), source()];
    expect(sourceTypeOf([web, { ...web }])).toBe("web");
    expect(sourceTypeOf([web, chain])).toBe("mixed");
    const mixed = quote({ sources: [chain, { ...web, role: "lookup", observedAt: null, fetchedAt: "2026-03-01T00:00:00.000Z" }] });
    expect(mixed).toMatchObject({ sourceType: "mixed", isStale: false, observedAt: chain.observedAt });
    expect((await check(await sign(mixed))).valid).toBe(true);
    const missing = quote({ sources: [chain, { ...web, observedAt: null }] });
    expect(missing).toMatchObject({ sourceType: "mixed", isStale: true, observedAt: null });
  });
  it("makes a verifier refuse a summary that does not follow from the sources, even if properly signed", async () => {
    const honest = quote({ sources: [source(), source({ type: "web", role: "lookup", observedAt: null })] });
    const lies: Partial<CanonicalPayload>[] = [
      { sourceType: "onchain" }, { isStale: true }, { observedAt: null }, { maxAgeSeconds: 5 }, { sources: honest.sources.map((s) => ({ ...s, role: "lookup" as const })) },
      { sources: [source({ observedAt: "2027-01-01T00:00:00.000Z" })], sourceType: "onchain", observedAt: "2027-01-01T00:00:00.000Z" },
      { validation: { ...honest.validation, status: "passed_with_warnings" } },
    ];
    expect((await check(await sign(honest))).valid).toBe(true);
    for (const lie of lies) expect(await check(await sign({ ...honest, ...lie })), JSON.stringify(lie)).toMatchObject({ valid: false, checks: { payloadHash: true, consistency: false } });
  });
  it("does not use a time from the future, and says so", () => {
    const near = quote({ sources: [source({ observedAt: "2026-01-02T03:09:05.678Z" })] });
    expect(near).toMatchObject({ isStale: false, validation: { status: "passed" } });
    const far = quote({ sources: [source({ observedAt: "2026-01-02T03:09:05.679Z" })] });
    expect(far).toMatchObject({ isStale: true, observedAt: null, sources: [{ observedAt: null }], validation: { status: "passed_with_warnings", warnings: [{ code: "source_time_in_future" }] } });
  });
  it("tells whether the data is stale now, apart from when it was fetched", async () => {
    const envelope = await sign(quote({ sources: [source({ maxAgeSeconds: 60 })] }));
    expect(await check(envelope)).toMatchObject({ valid: true, staleNow: false });
    expect(await checkAttestation(envelope, account.address, { now: new Date("2026-01-02T03:05:01Z") })).toMatchObject({ valid: true, expired: false, staleNow: true });
  });
});

/** The published formats. If this fails, a format has changed: that needs a new version, not a new expectation. */
describe("envelope formats", () => {
  it("has exactly these fields", async () => {
    expect(Object.keys(envelopeSchema.shape)).toEqual(["schemaVersion", "endpoint", "sourceType", "request", "sources", "observedAt", "maxAgeSeconds", "isStale", "data", "validation", "attestation"]);
    expect(Object.keys(sourceSchema.shape)).toEqual(["name", "type", "role", "locator", "fetchedAt", "observedAt", "maxAgeSeconds", "latencyMs", "blockNumber", "contentHash"]);
    expect(Object.keys(validationSchema.shape)).toEqual(["status", "checks", "warnings"]);
    expect(Object.keys(warningSchema.shape)).toEqual(["code", "message", "field"]);
    expect(Object.keys(attestationSchema.shape)).toEqual(["chainId", "signer", "payloadHash", "nonce", "paymentTransactionHash", "paymentAuthorizationNonce", "issuedAt", "expiresAt", "signature"]);
    expect(Object.keys(await sign(quote()))).toEqual(Object.keys(envelopeSchema.shape));
  });
  // CanonRegistry.t.sol asserts the same digests and signatures.
  it("still reads canon/2, by the vectors shared with CanonRegistry.t.sol, and never takes it for canon/3", async () => {
    const old = async (paid: typeof payment | null) => {
      const { attestation: { signature: _, ...unsigned }, ...payload } = await sign(quote(), paid);
      const before = { ...payload, schemaVersion: LEGACY_VERSION } as unknown as CanonicalPayload;
      const attestation = { ...unsigned, payloadHash: hashPayload(before) };
      const typed = attestationTypedData(payload.endpoint, attestation, { name: "CANON", version: "2", chainId: 4663 });
      return { digest: hashTypedData(typed as never), envelope: { ...before, attestation: { ...attestation, signature: await account.signTypedData(typed as never) } } };
    };
    const [paid, free] = [await old(payment), await old(null)];
    expect([paid.envelope.attestation.payloadHash, paid.digest, paid.envelope.attestation.signature, free.digest, free.envelope.attestation.signature]).toEqual([
      "0x4008673afb3085147ad5ba8377a3626c315fc4c6585325e4def9292aae292039",
      "0x0b888ffe05a5b56bc4b4d49139f9767d6aa68ec3d7d14c13cbaa2d71234e8748",
      "0xb3b5d6ee6045ae61ec4dc176bbf18662dc488b5faaaccc79edfa6162e87097467b42b81a935f3e691387b6d3639c9928104278663c2bf357ff5777bc2a5fff361c",
      "0xd3e5e4c8426ef2b309c031b05a6780438c40b88b9a692f9052810a0cf0aeab03",
      "0x97c0e9a9bfb94a27ee00131b8cfd0a47fe0aa7681b586db0bb49f13c967b3042023d21d8fb722fb953ffd1d31c3fa37a37101d60f1c5d740cf622d4195c8be621c",
    ]);
    for (const { envelope } of [paid, free]) {
      expect(await checkLegacyAttestation(envelope, account.address, { now })).toMatchObject({ valid: true });
      expect((await check(envelope)).checks.schema).toBe(false);
      // Not even if it says that it is a new one.
      expect((await check({ ...envelope, schemaVersion: "canon/3" })).valid).toBe(false);
    }
    expect((await checkLegacyAttestation(await sign(quote()), account.address, { now })).checks.schema).toBe(false);

    // An old response counts as a record only if the archive has both its signer and its signature. Each is refused by itself.
    const lookUp = (envelope: typeof paid.envelope, signers: string[], responses: string[]) => {
      const text = canonicalJson({ format: "CANON archive/1", deployment: "d", chainId: 4663, responses, signers: signers.map((s) => s.toLowerCase()), decisions: [] });
      return verifyArchived(envelope, { text, hash: contentHash(text) });
    };
    const listed = [contentHash(paid.envelope.attestation.signature)];
    expect(await lookUp(paid.envelope, [account.address], listed)).toMatchObject({ status: "genuine record" });
    expect(await lookUp(paid.envelope, [other.address], listed)).toMatchObject({ status: "not on record", reason: expect.stringMatching(/Nobody whose responses are in the archive signed it/) });
    expect(await lookUp(free.envelope, [account.address], listed)).toMatchObject({ status: "not on record", reason: expect.stringMatching(/It is not in the archive/) });
  });
  it("matches the example published in docs/ENVELOPE.md", async () => {
    const doc = readFileSync(new URL("../../../docs/ENVELOPE.md", import.meta.url), "utf8");
    const published = JSON.parse(/```json\n([\s\S]*?)```/.exec(doc)?.[1] ?? "null");
    expect(published).toEqual(await sign(quote()));
    expect(await check(published)).toMatchObject({ valid: true });
  });
  it("rejects another version, a renamed field and a missing field", async () => {
    const { data, ...rest } = await sign(quote());
    for (const bad of [{ ...rest, data, schemaVersion: "canon/2" }, { ...rest, payload: data }, rest]) expect((await check(bad)).checks.schema).toBe(false);
  });
});
