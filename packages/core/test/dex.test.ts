import { describe, expect, it } from "vitest";
import { type Pool, referencePrice } from "../src/chain/dex.js";
import { amountFromDecimal } from "../src/decimal.js";

const pool = (id: string, price: string | null, balance: string | null): Pool => ({
  venue: "uniswap-v3", pool: id, type: "concentrated", feePips: 500, activeLiquidity: "1", tick: 0, price: price === null ? null : amountFromDecimal(price, 18),
  reserves: balance === null ? null : { token: amountFromDecimal("0", 18), pair: amountFromDecimal(balance, 6) },
});
const outcome = (...pools: Pool[]) => {
  const { reference, warnings } = referencePrice(pools);
  return reference?.pool ?? warnings[0]?.code ?? null;
};

describe("DEX reference price", () => {
  // Balances and prices as read from Robinhood Chain on 2026-12-24.
  const aapl = [pool("a", "343.87", "49453"), pool("b", "343.10", "23542"), pool("c", "341.61", "826"), pool("d", "339.60", "5")];
  it("is the deepest pool when the others agree, whatever dust says", () => {
    expect(outcome(...aapl)).toBe("a");
    expect(outcome(...aapl, pool("dust", "900000", "3"))).toBe("a");
  });
  it("cannot be set by a new pool, however large, while an honest one holds 1% as much", () => {
    for (const balance of ["500", "49454", "4900000"]) expect(outcome(...aapl, pool("evil", "34387", balance)), balance).toBe("reference_pools_disagree");
    expect(outcome(pool("evil", "34387", "100000"), pool("evil2", "34387", "100000"), ...aapl)).toBe("reference_pools_disagree");
  });
  it("needs a second pool, and a known balance", () => {
    expect(outcome(pool("only", "1", "100"))).toBe("reference_not_corroborated");
    expect(outcome(pool("only", "1", "100"), pool("dust", "1", "0.5"))).toBe("reference_not_corroborated");
    expect(outcome(pool("v4", "1", null), pool("empty", null, "5"), pool("drained", "1", "0"))).toBe("reference_unavailable");
    expect(outcome()).toBeNull();
  });
  it("does not compare prices too small to tell apart", () => expect(outcome(pool("a", "0", "10"), pool("b", "0", "10"))).toBe("reference_pools_disagree"));
});
