import { type Address, type Hex, type Log, encodeAbiParameters, encodeEventTopics, erc20Abi, parseAbi, zeroHash } from "viem";
import { describe, expect, it } from "vitest";
import { authorizedTransfers, matchPayment, verifyEnvelopePayment } from "../src/chain/payment.js";
import type { CanonicalEnvelope } from "../src/envelope.js";

const addr = (n: number) => `0x${n.toString(16).padStart(40, "0")}` as Address;
const word = (n: number) => `0x${n.toString(16).padStart(64, "0")}` as Hex;
const [USDG, FAKE, payer, payTo, mallory] = [addr(1), addr(2), addr(3), addr(4), addr(5)];
const usedAbi = parseAbi(["event AuthorizationUsed(address indexed authorizer, bytes32 indexed nonce)"]);

const used = (authorizer: Address, nonce: number, address = USDG) =>
  ({ address, topics: encodeEventTopics({ abi: usedAbi, eventName: "AuthorizationUsed", args: { authorizer, nonce: word(nonce) } }), data: "0x" }) as unknown as Log;
const moved = (from: Address, to: Address, value: bigint, address = USDG) =>
  ({ address, topics: encodeEventTopics({ abi: erc20Abi, eventName: "Transfer", args: { from, to } }), data: encodeAbiParameters([{ type: "uint256" }], [value]) }) as unknown as Log;
const other = (address = USDG) => ({ address, topics: [word(99)], data: "0x" }) as unknown as Log;
const block = (...logs: Log[]) => logs.map((log, logIndex) => ({ ...log, logIndex }) as Log);
const expected = { asset: USDG, payer, payTo, amount: 5000n, authorizationNonce: word(7) };
const match = (...logs: Log[]) => matchPayment(block(...logs), expected)?.logIndex ?? null;

describe("matching a payment to its authorization", () => {
  it("accepts the transfer that the authorization made, wherever it is in the transaction", () => {
    expect(match(used(payer, 7), moved(payer, payTo, 5000n))).toBe(1);
    expect(match(moved(mallory, payTo, 5000n), used(mallory, 1), moved(mallory, payTo, 5000n), used(payer, 7), moved(payer, payTo, 5000n), moved(payer, payTo, 5000n))).toBe(4);
  });
  it("does not need the two events to be adjacent", () => {
    expect(match(used(payer, 7), other(), other(FAKE), moved(payer, payTo, 5000n, FAKE), moved(payer, payTo, 5000n))).toBe(4);
  });
  it("requires each of payer, recipient, amount and nonce", () => {
    expect(match(used(payer, 7), moved(mallory, payTo, 5000n))).toBeNull();
    expect(match(used(payer, 7), moved(payer, mallory, 5000n))).toBeNull();
    for (const value of [0n, 4999n, 5001n, 10_000n]) expect(match(used(payer, 7), moved(payer, payTo, value))).toBeNull();
    expect(match(used(payer, 8), moved(payer, payTo, 5000n))).toBeNull();
    expect(match(used(mallory, 7), moved(payer, payTo, 5000n))).toBeNull();
  });
  it("does not let a worthless authorization borrow a payment that belongs to another", () => {
    // Nonce 7 is spent on a transfer to self. The genuine payment beside it was made by nonce 8.
    expect(match(used(payer, 7), moved(payer, payer, 0n), used(payer, 8), moved(payer, payTo, 5000n))).toBeNull();
    expect(match(used(payer, 8), moved(payer, payTo, 5000n), used(payer, 7), moved(payer, payer, 0n))).toBeNull();
    // Nor if its own transfer is missing, or is followed by an ordinary transfer that fits.
    expect(match(used(payer, 7), used(payer, 8), moved(payer, payTo, 5000n))).toBeNull();
    expect(match(used(payer, 7), moved(payer, payer, 0n), moved(payer, payTo, 5000n))).toBeNull();
    expect(match(moved(payer, payTo, 5000n), used(payer, 7))).toBeNull();
  });
  it("does not add up partial transfers", () => expect(match(used(payer, 7), moved(payer, payTo, 2500n), moved(payer, payTo, 2500n))).toBeNull());
  it("ignores events from any other contract", () => {
    expect(match(used(payer, 7, FAKE), moved(payer, payTo, 5000n))).toBeNull();
    expect(match(used(payer, 7), moved(payer, payTo, 5000n, FAKE))).toBeNull();
  });
  it("orders by log index, and refuses an authorization that appears twice", () => {
    expect(matchPayment(block(used(payer, 7), moved(payer, payTo, 5000n)).reverse(), expected)).toEqual({ logIndex: 1 });
    expect(match(used(payer, 7), moved(payer, payTo, 5000n), used(payer, 7), moved(payer, payTo, 5000n))).toBeNull();
  });
  it("never gives one transfer to two authorizations, in any order of events", () => {
    let seed = 3;
    const random = (n: number) => (seed = (seed * 48_271) % 2_147_483_647) % n;
    let matched = 0;
    for (let i = 0; i < 5000; i++) {
      const nonces = [1, 2, 3, 4];
      const logs = block(...Array.from({ length: 2 + random(9) }, () => (random(2) && nonces.length ? used(payer, nonces.pop() as number) : moved(payer, payTo, 5000n))));
      const claims = [1, 2, 3, 4].map((n) => matchPayment(logs, { ...expected, authorizationNonce: word(n) })?.logIndex).filter((n) => n !== undefined);
      if (new Set(claims).size !== claims.length) throw new Error("one transfer was claimed twice");
      matched += claims.length;
    }
    expect(matched).toBeGreaterThan(5000);
  });
  it("lists every authorization with its transfer", () => {
    expect(authorizedTransfers(block(used(payer, 1), used(payer, 2), moved(payer, payTo, 1n)), USDG)).toMatchObject([{ authorizationNonce: word(1), transfer: null }, { transfer: { value: 1n, logIndex: 2 } }]);
  });
});

describe("checking an envelope's payment without trusting CANON", () => {
  const envelope = (hash: Hex | null, nonce: Hex | null) => ({ attestation: { paymentTransactionHash: hash, paymentAuthorizationNonce: nonce } }) as Pick<CanonicalEnvelope, "attestation">;
  const client = (logs: Log[] | null, status = "success") =>
    ({
      getBlockNumber: async () => 109n,
      getTransactionReceipt: async () => {
        if (!logs) throw Object.assign(new Error("x"), { name: "TransactionReceiptNotFoundError" });
        return { status, logs, blockNumber: 100n };
      },
    }) as never;
  const logs = block(used(payer, 6), moved(payer, payTo, 1n), used(payer, 7), moved(payer, payTo, 5000n));
  const terms = { asset: USDG, payTo };

  it("confirms the exact payment inside a batch", async () => {
    expect(await verifyEnvelopePayment(envelope(word(1), word(7)), client(logs), { ...terms, payer, amount: 5000n })).toEqual({ status: "confirmed", payer, amount: 5000n, blockNumber: 100n, confirmations: 10n });
    expect(await verifyEnvelopePayment(envelope(word(1), word(6)), client(logs), terms)).toMatchObject({ status: "confirmed", amount: 1n });
  });
  it("reports a free response, and refuses anything that differs", async () => {
    expect(await verifyEnvelopePayment(envelope(null, null), client(logs), terms)).toEqual({ status: "not_paid" });
    const bad: [ReturnType<typeof envelope>, never, object][] = [
      [envelope(word(1), word(9)), client(logs), terms], [envelope(word(1), word(7)), client(null), terms], [envelope(word(1), word(7)), client(logs, "reverted"), terms],
      [envelope(word(1), word(7)), client(logs), { ...terms, payTo: mallory }], [envelope(word(1), word(7)), client(logs), { ...terms, amount: 1n }],
      [envelope(word(1), word(7)), client(logs), { ...terms, payer: mallory }], [envelope(word(1), zeroHash), client(logs), terms],
    ];
    for (const [e, c, t] of bad) expect((await verifyEnvelopePayment(e, c, t as never)).status).toBe("mismatch");
  });
});
