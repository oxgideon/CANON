// Refunds, through the real commands, with a mock multisig and USDG stand-in on a local chain. No real multisig has been tested.
import { randomUUID } from "node:crypto";
import { readFileSync } from "node:fs";
import { REVIEWED_USDG_CODE, TRANSFER_WITH_AUTHORIZATION, randomNonce, usdgCode } from "@canon/core";
import { eq } from "drizzle-orm";
import { type Hex, concat, createWalletClient, encodeFunctionData, http, pad } from "viem";
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from "vitest";
import { loadConfig } from "../../src/config.js";
import { usdgAbi } from "../../src/contracts.js";
import { Refunds, refundNonce } from "../../src/refunds.js";
import { type Api, USDG, accounts, key } from "../harness.js";
import { type Payment } from "../attacks/client.js";
import { spawnCli } from "./cli.js";
import { HAS_CLUSTERS } from "./cluster.js";
import { approve, operatorEnv, request } from "./operators.js";
import { type World, createWorld, until } from "./world.js";
import { standIn } from "./stand-in.js";

const PRICE = 2000n;
describe.skipIf(!HAS_CLUSTERS)("refunds", () => {
  let world: World;
  let api: Api;
  let wallet: Hex;
  const owners = [accounts.deployer, accounts.oracle, accounts.stranger];
  let code: Hex;
  beforeAll(async () => {
    world = await createWorld();
    wallet = world.refundWallet.toLowerCase() as Hex;
    await world.chain.send("MockUSDG", "MockUSDG", USDG, "mint", [wallet, 1_000_000n]);
    api = await world.start();
    code = await usdgCode(api.service.chain.client, USDG);
  }, 90_000);
  afterEach(() => void vi.restoreAllMocks());
  afterAll(() => world?.close(), 60_000);

  const envFor = (who: string): Record<string, string> => ({
    NODE_ENV: "test", ORACLE_PRIVATE_KEY: key(2), RPC_URL: world.env.RPC_URL as string, DATABASE_URL: world.primary.url(), WITNESS_OPERATOR_URL: world.witness.url(who), TEST_USDG_CODE: code, ...operatorEnv(who, world.list),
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
    const number = /approve (\d+)/.exec(await ok("alice", "refunds", ["close", id]))![1] as string;
    await ok("bob", "witness", ["approve", number]);
    // The checker looks in its own time.
    await until(async () => (await api.service.maintain(), (await row(p)).status), (status) => status === "refund_due");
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
    await api.service.maintain();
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
    await api.service.maintain();
    expect(await row(p)).toMatchObject({ status: "refunded", refundTransactionHash: transactionHash });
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
    const attempt = (change: Record<string, string>, code_: Hex = code, client = "anvil/v1", from: string = wallet) => {
      const context = Object.assign(Object.create(api.service.chain), { client: Object.assign(Object.create(api.service.chain.client), { request: async (r: { method: string }) => (r.method === "web3_clientVersion" ? client : api.service.chain.client.request(r as never)) }) });
      const config = loadConfig({ NODE_ENV: "test", ORACLE_PRIVATE_KEY: key(2), RPC_URL: world.env.RPC_URL, ...change });
      return new Refunds(config, context, api.store, (text, values) => world.witness.sql(text, values, "alice") as never, { current: { ...world.list, terms: { ...world.list.terms, refundWallet: from.toLowerCase() as Hex } }, refund: () => null, refunds: [], vaults: [], wallets: [] }, code_).prepare("none").then(() => "allowed", (e: Error) => e.message);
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
    expect(await attempt({}, code, undefined, accounts.stranger.address)).toMatch(/not an ordinary wallet/);
    const weak = async (count: number, threshold: bigint) => attempt({}, code, undefined, await world.chain.deploy("Fixtures", "MockMultisig", [owners.slice(0, count).map((o) => o.address), threshold]));
    expect(await weak(3, 1n)).toMatch(/at least 3 owners/);
    expect(await weak(2, 2n)).toMatch(/at least 3 owners/);
  }, 60_000);
});

describe.skipIf(!HAS_CLUSTERS)("refunds that nobody is owed", () => {
  let world: World;
  let api: Api;
  let wallet: Hex;
  let code: Hex;
  const secrets = { payer: `0x${"51".repeat(32)}`, vault: accounts.stranger.address } as const;
  beforeAll(async () => {
    world = await createWorld();
    wallet = world.refundWallet.toLowerCase() as Hex;
    await world.chain.send("MockUSDG", "MockUSDG", USDG, "mint", [wallet, 1_000_000n]);
    api = await world.start();
    code = await usdgCode(api.service.chain.client, USDG);
    // Logins for people, exactly as DEPLOYMENT.md says.
    const guide = readFileSync(new URL("../../../../docs/DEPLOYMENT.md", import.meta.url), "utf8");
    const [, statements] = /-- operator logins\n([^]*?)```/.exec(guide) as unknown as [string, string];
    await world.primary.sql(statements);
    await world.primary.sql("CREATE ROLE alice LOGIN IN ROLE canon_operator; CREATE ROLE bob LOGIN IN ROLE canon_operator");
  }, 90_000);
  afterEach(() => void vi.restoreAllMocks());
  afterAll(() => world?.close(), 60_000);

  const run = (who: string, command: string, args: string[], env: Record<string, string> = {}) => spawnCli(command, args, {
    NODE_ENV: "test", ORACLE_PRIVATE_KEY: key(2), RPC_URL: world.env.RPC_URL as string, DATABASE_URL: world.primary.url(who), WITNESS_OPERATOR_URL: world.witness.url(who), TEST_USDG_CODE: code, ...operatorEnv(who, world.list), ...env,
  });
  const ok = async (...args: Parameters<typeof run>) => {
    const { code: exit, output } = await run(...args);
    if (exit) throw new Error(output);
    return output;
  };
  const numberIn = (output: string) => /approve (\d+)/.exec(output)![1] as string;
  const row = async (id: string) => (await api.store.findPayment({ id }))!;
  /** A genuine payment that was charged and not answered. */
  const unanswered = async () => {
    const p = await world.pay(api);
    vi.spyOn(api.store, "saveCandidate").mockRejectedValueOnce(new Error("signer lost"));
    expect((await world.ask(api, p)).status).toBe(502);
    await world.chain.test.mine({ blocks: 3 });
    await api.service.maintain();
    return (await api.store.findPayment({ authorizationKey: p.key }))!;
  };
  const due = async () => {
    const { id } = await unanswered();
    await ok("bob", "witness", ["approve", numberIn(await ok("alice", "refunds", ["close", id]))]);
    await until(async () => (await api.service.maintain(), (await row(id)).status), (status) => status === "refund_due");
    return row(id);
  };

  it("an operator's login to the primary database reads everything, and changes nothing but refunds", async () => {
    for (const table of ["payments", "witness_log", "candidates", "calls", "nonces", "gas_transactions", "deployment"])
      for (const attempt of [`DELETE FROM ${table}`, `INSERT INTO ${table} SELECT * FROM ${table}`, `TRUNCATE ${table}`])
        await expect(world.primary.sql(attempt, [], "alice"), attempt).rejects.toThrow(/permission denied/);
    await expect(world.primary.sql("UPDATE payments SET status = 'refunded'", [], "alice")).rejects.toThrow(/permission denied/);
    await expect(world.primary.sql("CREATE TABLE x (a int)", [], "alice")).rejects.toThrow(/permission denied/);
    expect(await ok("alice", "refunds", ["list"])).toMatch(/signed/);
  }, 30_000);

  /** Signs a transfer that the payment on record did not agree to, or none. */
  const transfer = async (nonce: Hex, to: Hex, value: bigint, validBefore: number) => {
    const message = { from: accounts.payer.address, to, value, validAfter: 0n, validBefore: BigInt(validBefore), nonce };
    const signature = await accounts.payer.signTypedData({ domain: { name: "Global Dollar", version: "1", chainId: 4663, verifyingContract: USDG }, types: TRANSFER_WITH_AUTHORIZATION, primaryType: "TransferWithAuthorization", message });
    await world.chain.send("MockUSDG", "MockUSDG", USDG, "transferWithAuthorization", [message.from, to, value, 0n, message.validBefore, nonce, signature]);
  };
  it.each<[string, { payTo?: Hex; asset?: Hex; moved?: [Hex | "vault", bigint] }, RegExp]>([
    ["went to somebody else's address", { payTo: secrets.vault, moved: [secrets.vault, PRICE] }, /not a vault of CANON/],
    ["was never made", {}, /No finalized block has this payment/],
    ["was made to somebody else, although the record names the vault", { moved: [secrets.vault, PRICE] }, /not a vault of CANON/],
    ["was smaller than the record says", { moved: ["vault", 1n] }, /says something else than the witness and the chain|your own look gives something else/],
    ["was larger than the record says", { moved: ["vault", PRICE + 1n] }, /says something else than the witness and the chain|your own look gives something else/],
    ["was made in another token", { asset: accounts.oracle.address }, /not made in/],
  ])("an API that was taken over gets nobody to refund a payment that %s", async (_, { payTo = world.chain.vault, asset = USDG, moved }, why) => {
    const nonce = randomNonce() as Hex;
    const validBefore = Math.floor(Date.now() / 1000) + 600;
    if (moved) await transfer(nonce, moved[0] === "vault" ? world.chain.vault : moved[0], moved[1], validBefore);
    await world.chain.test.mine({ blocks: 3 });
    // It writes what it likes into both databases, through its own logins.
    const authorizationKey = `eip155:4663:${asset}:${accounts.payer.address}:${nonce}`.toLowerCase();
    const known = { key: authorizationKey, validBefore, payer: accounts.payer.address, asset, payTo, amountUnits: String(PRICE) };
    expect(await api.service.payments.decider.register(known, true)).toMatchObject({ held: null });
    await world.witness.sql("UPDATE canon_witness.history SET at = now() - interval '31 days' WHERE key = $1", [authorizationKey]); // And it waits.
    // The checker finds the truth, and without it an API does not even get a decision. Money that did come in goes back.
    const arrived = moved?.[0] === "vault";
    if (!arrived) await world.stopChecker(); // What an honest one says about these is in checker.test.ts.
    expect(await api.service.payments.decider.decide(known, "refund", null)).toMatchObject({ decision: arrived ? "refund" : null });
    if (!arrived) {
      await expect(request(world.sql, "refund", authorizationKey)).rejects.toThrow(/no refund was decided/);
      // And now the checker is taken over as well: its login and its key say what the attacker likes.
      await standIn((text, values, login) => world.witness.sql(text, values, login)).confirm(authorizationKey);
      expect(await world.sql("SELECT decision FROM canon_witness.payments WHERE key = $1", [authorizationKey])).toEqual([{ decision: "refund" }]);
    }
    const model = await unanswered();
    const id = randomUUID();
    await world.primary.sql("INSERT INTO payments SELECT (jsonb_populate_record(p, $1)).* FROM payments p WHERE id = $2", [
      JSON.stringify({ id, authorization_key: authorizationKey, authorization_nonce: nonce, asset, pay_to: payTo, status: "refund_due", valid_before: validBefore, transaction_hash: `0x${randomUUID().replaceAll("-", "").repeat(2)}` }), model.id,
    ]);
    const refused = async (who: string, command: string, args: string[]) => expect(await run(who, command, args), `${command} ${args}`).toMatchObject({ code: 1, output: expect.stringMatching(why) });
    await refused("alice", "refunds", ["request", id]);
    // One operator goes round the command. The next one's command looks as well.
    const asked = await request(world.sql, "refund", authorizationKey);
    await refused("bob", "witness", ["approve", asked]);
    // Both go round it, and still the tool gives the owners nothing to sign, nor anyone something to submit.
    await approve(world.sql, asked);
    await refused("alice", "refunds", ["prepare", id]);
    const [state] = await world.sql<{ deployment: string }>("SELECT deployment FROM canon_witness.status()", [], "alice");
    await api.store.startRefund({ paymentId: id, wallet, nonce: refundNonce(state!.deployment, authorizationKey), requestedBy: "alice", approvedBy: "bob", validBefore });
    await refused("alice", "refunds", ["sign", id, "0x11"]);
    if (!arrived) await world.restartChecker();
    else {
      // What did come in is what can go back, once our own record says so too.
      await world.primary.sql("UPDATE payments SET paid_units = $1 WHERE id = $2", [String(moved![1]), id]);
      expect(await ok("alice", "refunds", ["request", id])).toMatch(/approve \d+/);
    }
    await world.ready(api);
  }, 60_000);

  it("refuses a payment whose payer or amount was changed in the primary database, or that asks for another wallet", async () => {
    const genuine = await due();
    for (const [change, back] of [[{ payer: accounts.stranger.address }, { payer: genuine.payer }], [{ amountUnits: "9999" }, { amountUnits: genuine.amountUnits }]] as const) {
      const { payments } = api.store.t;
      await api.store.db.update(payments).set(change).where(eq(payments.id, genuine.id));
      expect(await run("alice", "refunds", ["request", genuine.id])).toMatchObject({ code: 1, output: expect.stringMatching(/Someone has changed it/) });
      await api.store.db.update(payments).set(back).where(eq(payments.id, genuine.id));
    }
    const asked = numberIn(await ok("alice", "refunds", ["request", genuine.id]));
    // Somebody asks for the same refund from another wallet, with a valid signature.
    const elsewhere = await request(world.sql, "refund", genuine.authorizationKey, { content: `0x${"77".repeat(32)}` });
    expect(await run("bob", "witness", ["approve", elsewhere])).toMatchObject({ code: 1, output: expect.stringMatching(/your own look gives something else/) });
    // A vault is CANON's only while the list has it. Old ones stay in there.
    const knows = (vaults: string[]) => new Refunds(loadConfig({ ...world.env, NODE_ENV: "test", ORACLE_PRIVATE_KEY: key(2) }), api.service.chain, api.store, (text, values) => world.witness.sql(text, values, "alice") as never, { current: { ...world.list, terms: { ...world.list.terms, vaults: vaults.map((v) => v.toLowerCase() as Hex) } }, refund: () => null, refunds: [], vaults: [], wallets: [] }, code).original(genuine.authorizationKey);
    await expect(knows([accounts.oracle.address])).rejects.toThrow(/not a vault of CANON/);
    await expect(knows([accounts.oracle.address, world.chain.vault])).resolves.toMatchObject({ amountUnits: genuine.amountUnits });
    expect(await run("bob", "witness", ["approve", asked])).toMatchObject({ code: 0 });
  }, 60_000);

  it("a refund that was only marked as made is reported, put back, and does not stop the real one", async () => {
    const { id } = await due();
    await ok("bob", "witness", ["approve", numberIn(await ok("alice", "refunds", ["request", id]))]);
    const typed = JSON.parse(await ok("alice", "refunds", ["prepare", id]));
    await world.primary.sql("UPDATE refunds SET status = 'refunded', reported_hash = '0xinvented' WHERE payment_id = $1", [id], "alice");
    const errors: string[] = [];
    vi.spyOn(api.service.log, "error").mockImplementation((...args: any[]) => void errors.push(String(args.at(-1))));
    await api.service.maintain();
    expect(errors.join("\n")).toMatch(/marked as paid, and the chain does not show it/);
    expect((await row(id)).status).toBe("refund_due"); // Payers were never told that it was.
    // Whoever writes to the primary database can change that too. The chain still decides.
    await world.primary.sql("UPDATE payments SET status = 'refunded', refund_transaction_hash = '0xinvented' WHERE id = $1", [id]);
    // Now both say so. The weekly check of all refunds asks the chain about these too.
    expect(await ok("alice", "refunds", ["check"])).toMatch(/"status": "approved",\s+"note": "this was marked as refunded, and no finalized block shows it"/);
    await api.service.maintain();
    expect(await row(id)).toMatchObject({ status: "refund_due", refundTransactionHash: null });
    // And one with no refund on record at all.
    const other = await due();
    await world.primary.sql("UPDATE payments SET status = 'refunded', refund_transaction_hash = '0xinvented-too' WHERE id = $1", [other.id]);
    await api.service.maintain();
    expect(await row(other.id)).toMatchObject({ status: "refund_due", refundTransactionHash: null });
    const message = { ...typed.message, value: BigInt(typed.message.value), validAfter: 0n, validBefore: BigInt(typed.message.validBefore) };
    const signatures = await Promise.all([accounts.deployer, accounts.oracle].sort((a, b) => (a.address.toLowerCase() < b.address.toLowerCase() ? -1 : 1)).map((o) => o.signTypedData({ ...typed, message })));
    const call = JSON.parse(await ok("alice", "refunds", ["sign", id, concat(signatures)]));
    const hash = await createWalletClient({ account: accounts.stranger, transport: http(world.chain.rpcUrl) }).sendTransaction({ to: call.to, data: call.data, chain: null });
    await world.chain.test.mine({ blocks: 3 });
    expect(JSON.parse(await ok("alice", "refunds", ["check", id]))).toMatchObject({ status: "refunded" });
    await api.service.maintain();
    expect(await row(id)).toMatchObject({ status: "refunded", refundTransactionHash: hash });
  }, 100_000);

  it("another amount that reached the vault stays undecided at the witness, and is on the operators' list", async () => {
    const p = await world.pay(api);
    vi.spyOn(api.service.payments, "settle").mockRejectedValueOnce(new Error("the process stopped"));
    expect((await world.ask(api, p)).status).not.toBe(200);
    await transfer(p.payload.payload.authorization.nonce, world.chain.vault, 7n, Number(p.payload.payload.authorization.validBefore));
    await world.chain.test.mine({ blocks: 3 });
    for (let i = 0; i < 2; i++) await api.service.maintain();
    expect((await world.ask(api, p)).body).toMatchObject({ error: { code: "PAYMENT_HELD" }, payment: { status: "charged_final" } });
    expect(await ok("alice", "refunds", ["list"])).toMatch(/"status": "paid_otherwise",\s+"arrivedUnits": "7"/);
    expect(await world.sql("SELECT decision FROM canon_witness.payments WHERE key = $1", [p.key])).toEqual([{ decision: null }]);
  }, 60_000);
});
