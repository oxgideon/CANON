import { randomNonce } from "@canon/core";
import { type Hex, parseSignature, toEventSelector } from "viem";
import { afterAll, beforeAll, expect, it } from "vitest";
import { type Chain, USDG, accounts, startChain } from "./harness.js";

// The mock must behave like the deployed USDG, as seen on a private fork and by read-only calls to mainnet. test/fork-check.ts
// checks the same rules against the real code.
let chain: Chain;
beforeAll(async () => void (chain = await startChain()), 60_000);
afterAll(() => chain?.stop());

const domain = { name: "Global Dollar", version: "1", chainId: 4663, verifyingContract: USDG } as const;
const fields = (...names: [string, string][]) => names.map(([name, type]) => ({ name, type }));
const TRANSFER = { TransferWithAuthorization: fields(["from", "address"], ["to", "address"], ["value", "uint256"], ["validAfter", "uint256"], ["validBefore", "uint256"], ["nonce", "bytes32"]) };
const CANCEL = { CancelAuthorization: fields(["authorizer", "address"], ["nonce", "bytes32"]) };
const ALREADY_USED = [expect.objectContaining({ topics: expect.arrayContaining([toEventSelector("AuthorizationAlreadyUsed(address,bytes32)")]) })];
const now = async () => (await chain.test.getBlock()).timestamp;
const balance = () => chain.read("MockUSDG", "MockUSDG", USDG, "balanceOf", [accounts.stranger.address]) as Promise<bigint>;

async function transfer(nonce: Hex, value = 5n, validBefore?: bigint) {
  const message = { from: accounts.payer.address, to: accounts.stranger.address, value, validAfter: 0n, validBefore: validBefore ?? (await now()) + 600n, nonce };
  const signature = await accounts.payer.signTypedData({ domain, types: TRANSFER, primaryType: "TransferWithAuthorization", message });
  return chain.send("MockUSDG", "MockUSDG", USDG, "transferWithAuthorization", [message.from, message.to, value, 0n, message.validBefore, nonce, signature]);
}
async function cancel(nonce: Hex) {
  const { r, s, v } = parseSignature(await accounts.payer.signTypedData({ domain, types: CANCEL, primaryType: "CancelAuthorization", message: { authorizer: accounts.payer.address, nonce } }));
  return chain.send("MockUSDG", "MockUSDG", USDG, "cancelAuthorization", [accounts.payer.address, nonce, Number(v), r, s]);
}

it("reports success but moves nothing when an authorization is used again, whatever it now says", async () => {
  const nonce = randomNonce() as Hex;
  expect((await transfer(nonce)).logs).toHaveLength(2);
  const before = await balance();
  for (const value of [5n, 7n]) expect(await transfer(nonce, value)).toMatchObject({ status: "success", logs: ALREADY_USED });
  expect(await cancel(nonce)).toMatchObject({ status: "success", logs: ALREADY_USED });
  expect(await balance()).toBe(before);
});

it("reports success but moves nothing after a cancellation", async () => {
  const nonce = randomNonce() as Hex;
  expect((await cancel(nonce)).logs).toHaveLength(1);
  const before = await balance();
  expect(await transfer(nonce)).toMatchObject({ status: "success", logs: ALREADY_USED });
  expect(await balance()).toBe(before);
});

it("reverts once expired, even if used before, and leaves an unused nonce usable", async () => {
  const [used, fresh] = [randomNonce() as Hex, randomNonce() as Hex];
  await transfer(used);
  for (const nonce of [used, fresh]) await expect(transfer(nonce, 5n, (await now()) - 1n)).rejects.toThrow(/authorization window/);
  expect((await transfer(fresh)).logs).toHaveLength(2);
});
