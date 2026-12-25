import { type Hex, encodeAbiParameters, keccak256, parseAbiParameters, recoverTypedDataAddress } from "viem";
import { privateKeyToAccount } from "viem/accounts";
import { describe, expect, it } from "vitest";
import { PAYMENT_SCHEME, TRANSFER_WITH_AUTHORIZATION, createCanonPayment, paymentNonce } from "../src/chain/x402.js";

const account = privateKeyToAccount(`0x${"11".repeat(32)}`);
const USDG = "0x5fc5360D0400a0Fd4f2af552ADD042D716F1d168";
const canon = { scheme: PAYMENT_SCHEME, api: "https://api.example", deployment: "d1", epoch: "e1" } as const;
const secret = `0x${"5e".repeat(32)}`;
const terms = (over: object = {}, binding: object | undefined = canon) => ({
  x402Version: 2, resource: { url: "https://api.example/v1/quote" },
  accepts: [{ scheme: "exact", network: "eip155:4663", asset: USDG, amount: "5000", payTo: `0x${"22".repeat(20)}`, maxTimeoutSeconds: 120, extra: { name: "Global Dollar", version: "1", canon: binding }, ...over }],
});
const limits = { chainId: 4663, asset: USDG, maxAmount: 5000n, payTo: `0x${"22".repeat(20)}` } as const;

describe("payments to CANON", () => {
  it("binds the nonce to every part of the deployment and to the secret", () => {
    const nonce = paymentNonce(canon, secret);
    // Other languages have to compute the same value, so the encoding must not change.
    expect(nonce).toBe(keccak256(encodeAbiParameters(parseAbiParameters("string, string, string, string, bytes32"), ["CANON payment/2", "https://api.example", "d1", "e1", secret as Hex])));
    expect(nonce).toBe("0xe2e4958ec781ddf9e949586c0b715bd16b2ce27ae20a5dc0be76f81329b110e5");
    const others = [{ ...canon, api: "https://api.exampl" }, { ...canon, deployment: "d2" }, { ...canon, epoch: "e2" }, { ...canon, deployment: "d1e", epoch: "1" }].map((b) => paymentNonce(b, secret));
    expect(new Set([nonce, ...others, paymentNonce(canon, `0x${"5f".repeat(32)}`)]).size).toBe(6);
  });
  it("signs exactly the terms, with a new secret each time", async () => {
    const [a, b] = [await createCanonPayment(terms(), account, limits), await createCanonPayment(terms(), account, limits)];
    expect(a.retrievalNonce).not.toBe(b.retrievalNonce);
    const { authorization: auth, signature } = a.payload.payload;
    expect(auth).toMatchObject({ from: account.address, value: "5000", nonce: paymentNonce(canon, a.retrievalNonce) });
    const message = { from: auth.from as Hex, to: auth.to as Hex, value: 5000n, validAfter: 0n, validBefore: BigInt(auth.validBefore), nonce: auth.nonce as Hex };
    const domain = { name: "Global Dollar", version: "1", chainId: 4663, verifyingContract: USDG } as const;
    expect(await recoverTypedDataAddress({ domain, types: TRANSFER_WITH_AUTHORIZATION, primaryType: "TransferWithAuthorization", message, signature })).toBe(account.address);
    expect(JSON.parse(Buffer.from(a.headers["PAYMENT-SIGNATURE"], "base64").toString())).toEqual(JSON.parse(JSON.stringify(a.payload)));
    expect(JSON.stringify(a.payload)).not.toContain(a.retrievalNonce.slice(2));
  });
  it.each([
    ["a higher price", terms({ amount: "5001" }), limits, /over the limit/],
    ["another token", terms({ asset: `0x${"33".repeat(20)}` }), limits, /expected token/],
    ["another chain", terms({ network: "eip155:1" }), limits, /expected chain/],
    ["no deployment", terms({}, {}), limits, /which CANON deployment/],
    ["another payee", terms({ payTo: `0x${"44".repeat(20)}` }), limits, /not 0x2222/],
    ["a payee that the caller never named", terms(), { ...limits, payTo: undefined as never }, /Set limits.payTo/],
    ["an authorization that is good for too long", terms({ maxTimeoutSeconds: 901 }), limits, /901 seconds, and 900 is the most/],
    ["an authorization for no time at all", terms({ maxTimeoutSeconds: 0 }), limits, /the most/],
    ["another API", terms(), { ...limits, api: "https://other.example" }, /not https:\/\/other/],
  ])("refuses to sign for %s", async (_, required, limit, message) => {
    await expect(createCanonPayment(required, account, limit)).rejects.toThrow(message);
  });
});
