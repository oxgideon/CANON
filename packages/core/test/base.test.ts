import { readFileSync } from "node:fs";
import { privateKeyToAccount } from "viem/accounts";
import { beforeAll, describe, expect, it } from "vitest";
import { amountFromDecimal, amountFromUnits, exactDecimal, ratio } from "../src/decimal.js";
import { assessFreshness, envelopeSchema, freshnessSchema, signatureSchema, sourceSchema } from "../src/envelope.js";
import { canonicalJson } from "../src/json.js";
import { merkleProof, merkleRoot, receiptLeaf, verifyMerkleProof } from "../src/merkle.js";
import { signEnvelope } from "../src/sign.js";
import { type CanonicalEnvelope, ReplayGuard, hashPayload, verifyCanonicalEnvelope } from "../src/verify.js";

const account = privateKeyToAccount(`0x${"11".repeat(32)}`);
const other = privateKeyToAccount(`0x${"22".repeat(32)}`);

describe("decimals", () => {
  it.each([
    ["0.1", "0.1"], ["1e21", "1000000000000000000000"], ["1.50", "1.5"], ["-0", "0"], ["-0.0", "0"], ["1.23e-5", "0.0000123"],
    ["12.34e1", "123.4"], ["9007199254740993", "9007199254740993"], ["0.000", "0"], ["00012", "12"],
  ])("%s -> %s", (input, output) => expect(exactDecimal(input)).toBe(output));
  it("refuses non-numbers and huge exponents", () => {
    for (const bad of ["", "abc", "1e999999999", "0x10", "1,000", "Infinity"]) expect(exactDecimal(bad)).toBeNull();
  });
  it("scales exactly", () => {
    expect(amountFromUnits(1_234_500n, 6)).toEqual({ decimal: "1.2345", units: "1234500", decimals: 6 });
    expect(amountFromUnits(-5n, 2).decimal).toBe("-0.05");
    expect(amountFromUnits(7n, 0).decimal).toBe("7");
    expect(amountFromDecimal("189.98")).toEqual({ decimal: "189.98", units: "18998", decimals: 2 });
    expect(amountFromDecimal("0.01", 6).units).toBe("10000");
    expect(() => amountFromDecimal("0.0000001", 6)).toThrow(RangeError);
    expect(ratio(1n, 3n, 4).decimal).toBe("0.3333");
  });
});

describe("canonical JSON", () => {
  it("follows RFC 8785 ordering and escaping", () => {
    // Sorting vector from RFC 8785 section 3.2.3.
    const value = { "\u20ac": "Euro Sign", "\r": "Carriage Return", "\ufb33": "Hebrew Letter Dalet With Dagesh", "1": "One",
      "\ud83d\ude00": "Emoji: Grinning Face", "\u0080": "Control", "\u00f6": "Latin Small Letter O With Diaeresis" };
    expect(Object.values(JSON.parse(canonicalJson(Object.entries(value))) as [string, string][]).length).toBe(7);
    expect([...canonicalJson(value).matchAll(/:"([^"]+)"/g)].map((m) => m[1])).toEqual([
      "Carriage Return", "One", "Control", "Latin Small Letter O With Diaeresis", "Euro Sign", "Emoji: Grinning Face",
      "Hebrew Letter Dalet With Dagesh",
    ]);
  });
  it("rejects values without one unambiguous form", () => {
    for (const bad of [1.5, Number.NaN, 2 ** 53, -0, undefined, 1n, { a: undefined }, [, 1], "\ud800", new Date()])
      expect(() => canonicalJson(bad)).toThrow(TypeError);
  });
});

describe("envelope verification", () => {
  const now = new Date("2026-01-02T03:04:05.678Z");
  let envelope: CanonicalEnvelope;
  beforeAll(async () => {
    envelope = await signEnvelope({
      kind: "stock.quote", chainId: 4663, request: { symbol: "AAPL", skipped: undefined }, data: { price: { decimal: "1.5" }, list: ["a"] },
      sources: [{ name: "t", type: "inline", locator: null, fetchedAt: now.toISOString(), observedAt: null, latencyMs: 0, blockNumber: null, contentHash: null }],
      freshness: assessFreshness(null, 60, now), ttlSeconds: 60, now,
    }, account);
  });
  const check = (value: unknown, signer: string = account.address) => verifyCanonicalEnvelope(value, signer, { now });

  it("accepts an authentic envelope, before and after a JSON round trip with reordered keys", async () => {
    expect(await check(envelope)).toMatchObject({ valid: true, expired: false, reason: null });
    const reordered = Object.fromEntries(Object.entries(JSON.parse(JSON.stringify(envelope))).reverse());
    expect((await check(reordered)).valid).toBe(true);
  });
  it("rejects a change to any field, even if the attacker recomputes the hash", async () => {
    const mutations: Partial<Record<keyof CanonicalEnvelope, unknown>> = {
      kind: "normalize", chainId: 1, request: { symbol: "TSLA" }, data: { price: { decimal: "1.6" }, list: ["a"] },
      sources: [{ ...envelope.sources[0], latencyMs: 1 }], freshness: { ...envelope.freshness, status: "fresh" },
      issuedAt: "2026-01-02T03:04:05.679Z", expiresAt: "2027-01-02T03:04:05.678Z", nonce: `0x${"00".repeat(32)}`, signer: other.address,
    };
    for (const [key, value] of Object.entries(mutations)) {
      const forged = { ...envelope, [key]: value } as CanonicalEnvelope;
      expect((await check(forged)).checks.payloadHash, key).toBe(false);
      const { payloadHash: _p, signature: _s, ...unsigned } = forged;
      expect((await check({ ...forged, payloadHash: hashPayload(unsigned) })).valid, key).toBe(false);
    }
  });
  it("rejects added fields, wrong signers and substituted signatures", async () => {
    expect((await check({ ...envelope, extra: 1 })).checks.schema).toBe(false);
    expect((await check(envelope, other.address)).checks).toMatchObject({ signature: true, signer: false });
    expect((await check(envelope, "nonsense")).valid).toBe(false);
    expect((await check(null)).valid).toBe(false);
    expect((await check({ ...envelope, signature: { scheme: "eip712", value: `0x${"00".repeat(65)}` } })).valid).toBe(false);
  });
  it("rejects a payload hidden under __proto__", async () => {
    const smuggled = JSON.parse(JSON.stringify(envelope).replace('"data":{', '"data":{"__proto__":{"x":"y"},'));
    expect((await check(smuggled)).valid).toBe(false);
  });
  it("rejects the malleable twin of a valid signature", async () => {
    const n = 0xfffffffffffffffffffffffffffffffebaaedce6af48a03bbfd25e8cd0364141n;
    const sig = envelope.signature.value;
    const s = (n - BigInt(`0x${sig.slice(66, 130)}`)).toString(16).padStart(64, "0");
    const v = sig.slice(130) === "1b" ? "1c" : "1b";
    const twin = { ...envelope, signature: { scheme: "eip712", value: sig.slice(0, 66) + s + v } };
    expect((await check(twin)).reason).toMatch(/canonical form/);
  });
  it("reports expiry separately from authenticity, and checks the chain when asked", async () => {
    const later = await verifyCanonicalEnvelope(envelope, account.address, { now: new Date(now.getTime() + 61_000) });
    expect(later).toMatchObject({ valid: true, expired: true });
    expect((await verifyCanonicalEnvelope(envelope, account.address, { now, expectedChainId: 1 })).valid).toBe(false);
  });
  it("detects replays", () => {
    const guard = new ReplayGuard();
    expect(guard.accept(envelope, now.getTime())).toBe(true);
    expect(guard.accept(envelope, now.getTime())).toBe(false);
    expect(new ReplayGuard().accept(envelope, now.getTime() + 61_000)).toBe(false);
  });
});

/** The published `canon/1` format. If this fails, the format has changed: that needs a new version, not a new expectation. */
describe("envelope format canon/1", () => {
  const now = new Date("2026-01-02T03:04:05.678Z");
  const sign = () => signEnvelope({
    kind: "stock.quote", chainId: 4663, request: { symbol: "AAPL" }, data: { price: { decimal: "1.5", units: "15", decimals: 1 } },
    sources: [{ name: "t", type: "chain", locator: null, fetchedAt: now.toISOString(), observedAt: now.toISOString(), latencyMs: 12, blockNumber: "7", contentHash: null }],
    freshness: assessFreshness(now, 60, now), ttlSeconds: 60, nonce: `0x${"ab".repeat(32)}`, now,
  }, account);
  it("has exactly these fields", async () => {
    const envelope = await sign();
    expect(Object.keys(envelopeSchema.shape)).toEqual(["version", "kind", "chainId", "request", "data", "sources", "freshness", "issuedAt", "expiresAt", "nonce", "signer", "payloadHash", "signature"]);
    expect(Object.keys(envelope)).toEqual(Object.keys(envelopeSchema.shape));
    expect(Object.keys(sourceSchema.shape)).toEqual(["name", "type", "locator", "fetchedAt", "observedAt", "latencyMs", "blockNumber", "contentHash"]);
    expect(Object.keys(freshnessSchema.shape)).toEqual(["status", "observedAt", "ageSeconds", "maxAgeSeconds"]);
    expect(Object.keys(signatureSchema.shape)).toEqual(["scheme", "value"]);
    expect(envelope.version).toBe("canon/1");
  });
  it("matches the vector published in docs/ENVELOPE.md", async () => {
    const envelope = await sign();
    expect(envelope.payloadHash).toBe("0xa383d732b226060d7feb499c6de8cb24891380e7bc77786f693acd5a99d2385c");
    expect(envelope.signature.value).toBe("0x156af59db381b06eea3f27827baeb46367ec4a81cba8ea52b2c98a171eb9bd29226265a79c8ba2a96b6becc1cb1576c8c7e783ffe481d60a1e82ea6f62ced7fc1c");
    const doc = readFileSync(new URL("../../../docs/ENVELOPE.md", import.meta.url), "utf8");
    const published = JSON.parse(/```json\n([\s\S]*?)```/.exec(doc)?.[1] ?? "null");
    expect(published).toEqual(envelope);
    expect(await verifyCanonicalEnvelope(published, account.address, { now })).toMatchObject({ valid: true });
  });
  it("rejects another version, a renamed field and a missing field", async () => {
    const envelope = await sign();
    const { data, ...rest } = envelope;
    for (const other of [{ ...envelope, version: "canon/2" }, { ...rest, payload: data }, rest])
      expect((await verifyCanonicalEnvelope(other, account.address, { now })).checks.schema).toBe(false);
  });
});

describe("freshness", () => {
  const now = new Date("2026-01-01T00:01:00Z");
  it("marks the boundary correctly", () => {
    expect(assessFreshness(new Date("2026-01-01T00:00:00Z"), 60, now).status).toBe("fresh");
    expect(assessFreshness(new Date("2025-12-31T23:59:59Z"), 60, now).status).toBe("stale");
    expect(assessFreshness(null, 60, now).status).toBe("unknown");
  });
});

describe("merkle", () => {
  const word = (n: number) => `0x${n.toString(16).padStart(64, "0")}` as const;
  it("proves every leaf in trees of 1 to 9", () => {
    for (let size = 1; size <= 9; size++) {
      const leaves = Array.from({ length: size }, (_, i) =>
        receiptLeaf({ payloadHash: word(i), nonce: word(i), signer: account.address, issuedAt: 1n, paymentTransaction: word(0) }));
      const root = merkleRoot(leaves);
      leaves.forEach((leaf, i) => {
        expect(verifyMerkleProof(leaf, merkleProof(leaves, i), root)).toBe(true);
        if (size > 1) expect(verifyMerkleProof(leaves[(i + 1) % size] as `0x${string}`, merkleProof(leaves, i), root)).toBe(false);
      });
    }
    expect(() => merkleRoot([])).toThrow();
  });
  it("matches the vector asserted in CanonRegistry.t.sol", () => {
    expect(receiptLeaf({ payloadHash: word(0x11), nonce: word(0x22), signer: "0x000000000000000000000000000000000000bEEF",
      issuedAt: 1_700_000_000n, paymentTransaction: word(0x33) })).toMatchInlineSnapshot(`"0xc01dad8db3a4f818c59719d2d90749a654ab3737f7ed138507714d34e3ff292c"`);
  });
});
