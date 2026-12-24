// Refunds, through the real commands, with a mock multisig and USDG stand-in on a local chain. No real multisig has been tested.
import { type Hex, concat, createWalletClient, encodeFunctionData, http, pad } from "viem";
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from "vitest";
import { loadConfig } from "../../src/config.js";
import { usdgAbi } from "../../src/contracts.js";
import { REVIEWED_USDG_CODE, Refunds, usdgCode } from "../../src/refunds.js";
import { type Api, USDG, accounts, key } from "../harness.js";
import { type Payment } from "../attacks/client.js";
import { spawnCli } from "./cli.js";
import { HAS_CLUSTERS } from "./cluster.js";
import { type World, createWorld } from "./world.js";

const PRICE = 2000n;
describe.skipIf(!HAS_CLUSTERS)("refunds", () => {
  let world: World;
  let api: Api;
  let wallet: Hex;
  const owners = [accounts.deployer, accounts.oracle, accounts.stranger];
  let code: Hex;
  beforeAll(async () => {
    world = await createWorld();
    wallet = await world.chain.deploy("Fixtures", "MockMultisig", [owners.map((o) => o.address), 2n]);
    await world.chain.send("MockUSDG", "MockUSDG", USDG, "mint", [wallet, 1_000_000n]);
    api = await world.start();
    code = await usdgCode(api.service.chain.client, USDG);
  }, 90_000);
  afterEach(() => void vi.restoreAllMocks());
  afterAll(() => world?.close());

  const envFor = (who: string): Record<string, string> => ({
    NODE_ENV: "test", ORACLE_PRIVATE_KEY: key(2), RPC_URL: world.env.RPC_URL as string, DATABASE_URL: world.primary.url(), WITNESS_OPERATOR_URL: world.witness.url(who), REFUND_WALLET_ADDRESS: wallet, TEST_USDG_CODE: code,
  });
  const run = async (who: string, command: string, args: string[], env: Record<string, string> = {}) => spawnCli(command, args, { ...envFor(who), ...env });
  const ok = async (...args: Parameters<typeof run>) => {
    const { code: exit, output } = await run(...args);
    if (exit) throw new Error(output);
    return output;
  };
  const row = async (p: Payment) => (await api.store.findPayment({ authorizationKey: p.key }))!;
  const held = (who: string) => world.chain.read("MockUSDG", "MockUSDG", USDG, "balanceOf", [who]) as Promise<bigint>;
  /** A payment that was charged, never answered, and given up. */
  const due = async () => {
    const p = await world.pay(api);
    vi.spyOn(api.store, "saveCandidate").mockRejectedValueOnce(new Error("signer lost"));
    expect((await world.ask(api, p)).status).toBe(502);
    await world.chain.test.mine({ blocks: 3 });
    await api.service.maintain();
    const { id } = await row(p);
    await ok("alice", "refunds", ["close", id]);
    await api.service.maintain();
    expect((await row(p)).status).toBe("refund_due");
    return { p, id };
  };
  const agree = async (id: string) => {
    const number = /approve (\d+)/.exec(await ok("alice", "refunds", ["request", id]))![1] as string;
    await ok("bob", "witness", ["approve", number]);
  };
  const signature = async (typed: any, by = owners.slice(0, 2)) => {
    const message = { ...typed.message, value: BigInt(typed.message.value), validAfter: BigInt(typed.message.validAfter), validBefore: BigInt(typed.message.validBefore) };
    const signed = await Promise.all([...by].sort((a, b) => (a.address.toLowerCase() < b.address.toLowerCase() ? -1 : 1)).map((o) => o.signTypedData({ ...typed, message })));
    return concat(signed);
  };
  const submit = async ({ to, data }: { to: Hex; data: Hex }) => {
    const hash = await createWalletClient({ account: accounts.stranger, transport: http(world.chain.rpcUrl) }).sendTransaction({ to, data, chain: null });
    return world.chain.test.waitForTransactionReceipt({ hash });
  };
  const parse = (output: string) => JSON.parse(output) as any;

  it("pays once, after two people and the multisig agreed, whatever happens in between", async () => {
    const { p, id } = await due();
    expect((await world.ask(api, p)).body.error.code).toBe("REFUND_DUE");
    expect(await run("alice", "refunds", ["prepare", id])).toMatchObject({ code: 1, output: expect.stringMatching(/Two people have to agree/) });
    const number = /approve (\d+)/.exec(await ok("alice", "refunds", ["request", id]))![1] as string;
    expect(await run("alice", "witness", ["approve", number])).toMatchObject({ code: 1, output: expect.stringMatching(/another person/) });
    await ok("bob", "witness", ["approve", number]);
    const typed = parse(await ok("alice", "refunds", ["prepare", id]));
    expect(typed.message).toMatchObject({ from: wallet, to: accounts.payer.address, value: String(PRICE) });
    for (const bad of [await signature(typed, owners.slice(0, 1)), await signature(typed, [accounts.payer, accounts.oracle]), await signature({ ...typed, message: { ...typed.message, value: "1" } })])
      expect(await run("alice", "refunds", ["sign", id, bad])).toMatchObject({ code: 1, output: expect.stringMatching(/does not accept/) });
    const call = parse(await ok("alice", "refunds", ["sign", id, await signature(typed)]));
    const before = await held(accounts.payer.address);

    // Someone claims to have sent it. A successful transaction that is something else proves nothing.
    await world.chain.send("MockUSDG", "MockUSDG", USDG, "mint", [accounts.stranger.address, PRICE]);
    const { transactionHash: unrelated } = await world.chain.send("MockUSDG", "MockUSDG", USDG, "transfer", [accounts.payer.address, PRICE], accounts.stranger);
    await ok("alice", "refunds", ["sent", id, unrelated]);
    await world.chain.test.mine({ blocks: 3 });
    expect(parse(await ok("alice", "refunds", ["check", id]))).toMatchObject({ status: "sent" });

    const paid = await submit(call);
    expect(parse(await ok("alice", "refunds", ["check", id]))).toMatchObject({ status: "sent" }); // Not final yet.
    const repeated = await submit(call);
    expect(repeated.status).toBe("success"); // USDG says so, although it did nothing.
    await world.chain.test.mine({ blocks: 3 });
    expect(parse(await ok("alice", "refunds", ["check", id]))).toMatchObject({ status: "refunded" });
    expect((await row(p)).refundTransactionHash).toBe(paid.transactionHash);
    expect((await held(accounts.payer.address)) - before).toBe(PRICE + PRICE); // The stranger's gift, and one refund.
    expect((await world.ask(api, p)).body.error.message).toContain(paid.transactionHash);
    expect(await run("alice", "refunds", ["request", id])).toMatchObject({ code: 1, output: expect.stringMatching(/is refunded/) });
  }, 100_000);

  it("our records go back to before the refund: preparing it again finds it on the chain", async () => {
    const { p, id } = await due();
    await agree(id);
    await world.primary.dump("refund.dump");
    const typed = parse(await ok("alice", "refunds", ["prepare", id]));
    const { transactionHash } = await submit(parse(await ok("alice", "refunds", ["sign", id, await signature(typed)])));
    await world.chain.test.mine({ blocks: 3 });
    await world.primary.restoreDump("refund.dump");
    expect(await run("alice", "refunds", ["prepare", id])).toMatchObject({ code: 1, output: expect.stringMatching(/is refunded/) });
    expect(await row(p)).toMatchObject({ status: "refunded", refundTransactionHash: transactionHash });
    // From another wallet, the nonce would not have protected anyone. That is refused for another payment too.
    const other = await due();
    await agree(other.id);
    const second = await world.chain.deploy("Fixtures", "MockMultisig", [owners.map((o) => o.address), 2n]);
    expect(await run("alice", "refunds", ["prepare", other.id], { REFUND_WALLET_ADDRESS: second })).toMatchObject({ code: 1, output: expect.stringMatching(/cannot be paid from another/) });
  }, 100_000);

  it("an authorization that was used for something else is for people to look into, and an expired one is signed again with the same nonce", async () => {
    const misused = await due();
    await agree(misused.id);
    const typed = parse(await ok("alice", "refunds", ["prepare", misused.id]));
    await ok("alice", "refunds", ["sign", misused.id, await signature(typed)]);
    // The owners sign something else with the same nonce, outside the tool.
    const wrong = { ...typed, message: { ...typed.message, value: "1" } };
    const { from, to, validAfter, validBefore, nonce } = typed.message;
    await submit({ to: USDG, data: encodeFunctionData({ abi: usdgAbi, functionName: "transferWithAuthorization", args: [from, to, 1n, BigInt(validAfter), BigInt(validBefore), nonce, await signature(wrong)] }) });
    await world.chain.test.mine({ blocks: 3 });
    expect(parse(await ok("alice", "refunds", ["check", misused.id]))).toMatchObject({ status: "investigate", note: expect.stringMatching(/used for something else/) });
    expect(await run("alice", "refunds", ["prepare", misused.id])).toMatchObject({ code: 1, output: expect.stringMatching(/investigate/) });

    const late = await due();
    await agree(late.id);
    const first = parse(await ok("alice", "refunds", ["prepare", late.id]));
    const call = parse(await ok("alice", "refunds", ["sign", late.id, await signature(first)]));
    // The clock of the chain moves for good, so this comes last.
    await world.chain.test.setNextBlockTimestamp({ timestamp: BigInt(first.message.validBefore) });
    await world.chain.test.mine({ blocks: 1 });
    expect(parse(await ok("alice", "refunds", ["check", late.id]))).toMatchObject({ status: "signed" }); // That block could still be replaced.
    await world.chain.test.mine({ blocks: 3 });
    expect(parse(await ok("alice", "refunds", ["check", late.id]))).toMatchObject({ status: "approved", note: expect.stringMatching(/expired unused/) });
    expect((await submit(call).catch(() => ({ status: "reverted" }))).status).toBe("reverted");
    expect((await api.store.findRefund(late.id))?.nonce).toBe(first.message.nonce);
  }, 100_000);

  it("lists money that came in without a record", async () => {
    const before = parse(await ok("alice", "refunds", ["reconcile", world.chain.vault, "0"]));
    await world.chain.send("MockUSDG", "MockUSDG", USDG, "mint", [accounts.stranger.address, 77n]);
    const { transactionHash } = await world.chain.send("MockUSDG", "MockUSDG", USDG, "transfer", [world.chain.vault, 77n], accounts.stranger);
    await world.chain.test.mine({ blocks: 3 });
    const after = parse(await ok("alice", "refunds", ["reconcile", world.chain.vault, "0"]));
    expect(before).toEqual([]);
    expect(after).toMatchObject([{ transactionHash, units: "77", from: accounts.stranger.address }]);
  }, 60_000);

  it("stays off in production, off a test chain, with a weak wallet, and when the code of USDG is not the reviewed one", async () => {
    const attempt = (change: Record<string, string>, code_: Hex = code, client = "anvil/v1") => {
      const context = Object.assign(Object.create(api.service.chain), { client: Object.assign(Object.create(api.service.chain.client), { request: async (r: { method: string }) => (r.method === "web3_clientVersion" ? client : api.service.chain.client.request(r as never)) }) });
      const config = loadConfig({ NODE_ENV: "test", ORACLE_PRIVATE_KEY: key(2), RPC_URL: world.env.RPC_URL, REFUND_WALLET_ADDRESS: wallet, ...change });
      return new Refunds(config, context, api.store, (text, values) => world.witness.sql(text, values, "alice") as never, code_).prepare("none").then(() => "allowed", (e: Error) => e.message);
    };
    expect(await attempt({})).toMatch(/No payment/); // Everything before that was in order.
    expect(await attempt({}, code, "nitro/v3.14.0")).toMatch(/disabled outside a local test chain/);
    const production = { NODE_ENV: "production", PUBLIC_API_URL: "https://a.example", DATABASE_URL: "postgres://x.example/a" };
    expect(await attempt(production)).toMatch(/disabled/);
    expect(await attempt({}, REVIEWED_USDG_CODE)).toMatch(/code of USDG changed/);
    // The real one keeps its payment rules in a second contract, whose address is in its storage.
    const slot = { address: USDG, index: "0x2fd2aaa45bbe436fda05d4bfa9527cf171065653c03726b9b3188b6240718865" } as const;
    await world.chain.test.setStorageAt({ ...slot, value: pad(wallet) });
    expect(await attempt({})).toMatch(/code of USDG changed/);
    await world.chain.test.setStorageAt({ ...slot, value: pad("0x") });
    expect(await attempt({ REFUND_WALLET_ADDRESS: accounts.stranger.address })).toMatch(/not an ordinary wallet/);
    const weak = async (count: number, threshold: bigint) => attempt({ REFUND_WALLET_ADDRESS: await world.chain.deploy("Fixtures", "MockMultisig", [owners.slice(0, count).map((o) => o.address), threshold]) });
    expect(await weak(3, 1n)).toMatch(/at least 3 owners/);
    expect(await weak(2, 2n)).toMatch(/at least 3 owners/);
  }, 60_000);
});
