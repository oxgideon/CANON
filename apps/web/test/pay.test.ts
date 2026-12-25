import { expect, it } from "vitest";
import { createCanonPayment } from "@canon/core/pay";
import { privateKeyToAccount } from "viem/accounts";
import { limits } from "../lib/pay";

// What the page signs is fixed when it is built. An API that somebody took over must not be able to widen it.
const VAULT = `0x${"22".repeat(20)}`;
const signer = privateKeyToAccount(`0x${"11".repeat(32)}`);
const terms = (over: object = {}) => ({
  x402Version: 2,
  accepts: [{ scheme: "exact", network: "eip155:4663", asset: "0x5fc5360D0400a0Fd4f2af552ADD042D716F1d168", amount: "5000", payTo: VAULT, maxTimeoutSeconds: 120, extra: { name: "Global Dollar", version: "1", canon: { scheme: "CANON payment/1", api: "https://a.example", deployment: "d", epoch: "e" } }, ...over }],
});

it("signs only for the vault, token, chain and amount that it was built with", async () => {
  await expect(createCanonPayment(terms(), signer, limits(VAULT, "0.005"))).resolves.toHaveProperty("retrievalNonce");
  for (const [change, why] of [[{ payTo: `0x${"33".repeat(20)}` }, /not 0x2222/], [{ asset: `0x${"33".repeat(20)}` }, /expected token/], [{ network: "eip155:1" }, /expected chain/], [{ amount: "5001" }, /over the limit/]] as const)
    await expect(createCanonPayment(terms(change), signer, limits(VAULT, "0.005"))).rejects.toThrow(why);
});
it("signs nothing if it was built without the vault", () => {
  for (const vault of ["", "0x1", undefined]) expect(() => limits(vault)).toThrow(/without CANON's vault/);
});
