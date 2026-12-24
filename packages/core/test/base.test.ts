import { privateKeyToAccount } from "viem/accounts";
import { describe, expect, it } from "vitest";
import { amountFromDecimal, amountFromUnits, exactDecimal, ratio } from "../src/decimal.js";
import { canonicalJson } from "../src/json.js";
import { merkleProof, merkleRoot, receiptLeaf, verifyMerkleProof } from "../src/merkle.js";

const account = privateKeyToAccount(`0x${"11".repeat(32)}`);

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
