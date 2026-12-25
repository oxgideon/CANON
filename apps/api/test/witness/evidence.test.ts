// What the chain says against a decision: finding a false one, putting it right, and what owners of the refund wallet check.
import { writeFileSync } from "node:fs";
import { listText, usdgCode, type OperatorList } from "@canon/core";
import { type Hex, concat, createWalletClient, http } from "viem";
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from "vitest";
import { refundNonce } from "../../src/refunds.js";
import type { Registration } from "../../src/witness.js";
import { type Payment } from "../attacks/client.js";
import { type Api, USDG, accounts, key } from "../harness.js";
import { spawnCli } from "./cli.js";
import { HAS_CLUSTERS } from "./cluster.js";
import { newest, operatorEnv, pinOf, pinText, request, seconds } from "./operators.js";
import { standIn } from "./stand-in.js";
import { type World, createWorld, until } from "./world.js";

const DAY = 86_400;
describe.skipIf(!HAS_CLUSTERS)("the chain against a decision", () => {
  let world: World;
  let api: Api;
  let code: Hex;
  let list: OperatorList;
  const owners = [accounts.deployer, accounts.oracle, accounts.stranger].sort((x, y) => (x.address.toLowerCase() < y.address.toLowerCase() ? -1 : 1));
  beforeAll(async () => {
    world = await createWorld();
    list = world.list;
    await world.chain.send("MockUSDG", "MockUSDG", USDG, "mint", [world.refundWallet, 1_000_000n]);
    api = await world.start();
    code = await usdgCode(api.service.chain.client, USDG);
  }, 90_000);
  afterEach(() => void vi.restoreAllMocks());
  afterAll(() => world?.close(), 60_000);

  const run = (who: string, command: string, args: string[], env: Record<string, string> = {}) =>
    spawnCli(command, args, { ORACLE_PRIVATE_KEY: key(2), RPC_URL: world.env.RPC_URL as string, DATABASE_URL: world.primary.url(), WITNESS_OPERATOR_URL: world.witness.url(who), TEST_USDG_CODE: code, ...operatorEnv(who, list), ...env }, world.primary.base);
  const ok = async (...args: Parameters<typeof run>) => {
    const { code: exit, output } = await run(...args);
    if (exit) throw new Error(output);
    return output;
  };
  const refused = async (why: RegExp, ...args: Parameters<typeof run>) => expect(await run(...args), args.slice(1, 3).join(" ")).toMatchObject({ code: 1, output: expect.stringMatching(why) });
  const numberIn = (output: string) => /approve (\d+)/.exec(output)![1] as string;
  const both = async (command: string, args: string[]) => ok("bob", "witness", ["approve", numberIn(await ok("alice", command, args))]);
  const row = async (p: Payment) => (await api.store.findPayment({ authorizationKey: p.key }))!;
  const land = async ({ payload }: Payment) => {
    const { from, to, value, validAfter, validBefore, nonce } = payload.payload.authorization;
    const { transactionHash } = await world.chain.send("MockUSDG", "MockUSDG", USDG, "transferWithAuthorization", [from, to, BigInt(value), BigInt(validAfter), BigInt(validBefore), nonce, payload.payload.signature]);
    await world.chain.test.mine({ blocks: 3 });
    return transactionHash as Hex;
  };
  /** The API and the checker were both taken over: their logins and their keys say what the attacker likes. */
  const decideFalsely = async (known: Registration, decision: "response" | "refund" | "void", hash: string | null) => {
    await world.stopChecker();
    await api.service.payments.decider.decide(known, decision, hash).catch(() => {});
    await standIn((text, values, login) => world.witness.sql(text, values, login)).confirm(known.key);
    expect(await world.sql("SELECT decision FROM canon_witness.payments WHERE key = $1", [known.key])).toEqual([{ decision }]);
  };
  /** An API and a checker that were taken over, or whose providers lied, call a payment void that can still be made. */
  const falseVoid = async () => {
    const p = await world.pay(api);
    vi.spyOn(api.service.payments, "settle").mockRejectedValueOnce(new Error("the process stopped"));
    expect((await world.ask(api, p)).status).not.toBe(200);
    const { payer, asset, payTo, amountUnits, validBefore } = await row(p);
    await decideFalsely({ key: p.key, validBefore, payer, asset, payTo, amountUnits }, "void", null);
    await world.ask(api, p);
    expect((await row(p)).status).toBe("void");
    await world.restartChecker();
    await world.ready(api);
    return p;
  };
  const due = async () => {
    const p = await world.pay(api);
    vi.spyOn(api.store, "saveCandidate").mockRejectedValueOnce(new Error("signer lost"));
    expect((await world.ask(api, p)).status).toBe(502);
    await world.chain.test.mine({ blocks: 3 });
    await api.service.maintain();
    await both("refunds", ["close", (await row(p)).id]);
    // The checker looks in its own time.
    await until(async () => (await api.service.maintain(), (await row(p)).status), (status) => status === "refund_due");
    return row(p);
  };
  const signature = async (typed: any) => {
    const message = { ...typed.message, value: BigInt(typed.message.value), validAfter: 0n, validBefore: BigInt(typed.message.validBefore) };
    return concat(await Promise.all(owners.slice(0, 2).map((o) => o.signTypedData({ ...typed, message }))));
  };
  const submit = async ({ to, data }: { to: Hex; data: Hex }) => {
    const hash = await createWalletClient({ account: accounts.stranger, transport: http(world.chain.rpcUrl) }).sendTransaction({ to, data, chain: null });
    await world.chain.test.mine({ blocks: 3 });
    return hash;
  };

  it("a payment that was just answered is not a false one, and one that was never made is", async () => {
    const p = await world.pay(api);
    expect((await world.ask(api, p)).status).toBe(200);
    expect(JSON.parse(await ok("alice", "operator", ["audit"]))).toEqual({ checked: 1, notFinalYet: 1, wrong: [] });
    await world.chain.test.mine({ blocks: 3 });
    expect(JSON.parse(await ok("alice", "operator", ["audit"]))).toEqual({ checked: 1, notFinalYet: 0, wrong: [] });
    // An API that was taken over answers a payment that nobody made, or calls a refund due. Both show, the first once it expired.
    const { payer, asset, payTo, amountUnits } = await row(p);
    const made = async (decision: "response" | "refund", validBefore: number) => {
      const known = { key: `${p.key.slice(0, -64)}${decision === "refund" ? "a".repeat(64) : "b".repeat(64)}`, validBefore, payer, asset, payTo, amountUnits };
      await api.service.payments.decider.register(known, true);
      await world.witness.sql("UPDATE canon_witness.history SET at = now() - interval '31 days' WHERE key = $1", [known.key]);
      await decideFalsely(known, decision, decision === "refund" ? null : "c".repeat(64));
      return known.key;
    };
    const response = await made("response", seconds() + 6);
    expect(JSON.parse(await ok("alice", "operator", ["audit"]))).toMatchObject({ notFinalYet: 1, wrong: [] });
    await new Promise((resolve) => setTimeout(resolve, 6_000));
    await world.chain.test.mine({ blocks: 3 });
    const refund = await made("refund", seconds() + 600);
    const { output } = await run("alice", "operator", ["audit"]);
    for (const key of [response, refund]) expect(output).toContain(key);
    expect(output.match(/"problem": "No finalized block has this payment/g)).toHaveLength(2);
    // The next tests start with a witness that has neither.
    await world.witness.sql("UPDATE canon_witness.payments SET disproved = true WHERE key = ANY($1)", [[response, refund]]);
    await world.restartChecker();
    await world.ready(api);
  }, 60_000);

  it("one look at the chain finds a payment that was falsely called void, and two operators make it refundable", async () => {
    const p = await falseVoid();
    // Nothing has happened yet that anyone could see, except that it cannot be void before it expired.
    await refused(/no finalized block says that it can no longer be made/, "alice", "operator", ["audit"]);
    await refused(/No finalized block has this payment/, "alice", "witness", ["disprove", p.key]);
    await land(p);
    const report = await run("alice", "operator", ["audit"]);
    expect(report).toMatchObject({ code: 1, output: expect.stringMatching(/called void, and the chain shows that it was made/) });
    expect(report.output).toContain(p.key);
    // One operator cannot say so alone, and not about other evidence than the second one finds.
    const forged = await request(world.sql, "disprove", p.key, { content: `0x${"7".repeat(64)}` });
    await refused(/your own look gives something else/, "bob", "witness", ["approve", forged]);
    const id = numberIn(await ok("alice", "witness", ["disprove", p.key]));
    await refused(/another person/, "alice", "witness", ["approve", id]);
    expect(await ok("bob", "witness", ["approve", id])).toMatch(/a refund is possible/);
    await refused(/was not called void/, "alice", "witness", ["disprove", p.key]);
    // The decision itself stays what it was. The payer is told that a refund is due.
    expect(await world.sql("SELECT decision, disproved FROM canon_witness.payments WHERE key = $1", [p.key])).toEqual([{ decision: "void", disproved: true }]);
    // The API reads what operators did at its next heartbeat.
    await until(() => api.service.maintain().then(() => row(p)), ({ status }) => status === "refund_due");
    expect((await world.ask(api, p)).body.error.code).toBe("REFUND_DUE");
    expect(await ok("alice", "operator", ["audit"])).toMatch(/"wrong": \[\]/);
    const { id: payment } = await row(p);
    await both("refunds", ["request", payment]);
    const typed = JSON.parse(await ok("alice", "refunds", ["prepare", payment]));
    await submit(JSON.parse(await ok("alice", "refunds", ["sign", payment, await signature(typed)])));
    expect(JSON.parse(await ok("alice", "refunds", ["check", payment]))).toMatchObject({ status: "refunded" });
  }, 100_000);

  it("the daily check stops everything when it finds a false decision, and two operators have to go on", async () => {
    const p = await falseVoid();
    await land(p);
    const [{ seq }] = (await world.sql("SELECT max(seq) - 1 AS seq FROM canon_witness.history WHERE kind = 'decide'")) as [{ seq: string }];
    await refused(/Everything is stopped/, "carol", "operator", ["audit", "--since", seq, "--freeze"]);
    await expect(world.pay(api).then((q) => world.ask(api, q))).resolves.toMatchObject({ status: 503 });
    await both("witness", ["disprove", p.key]);
    await both("witness", ["resume"]);
    expect(await ok("carol", "operator", ["audit"])).toMatch(/"wrong": \[\]/);
    await world.stop(api);
    api = await world.start();
  }, 60_000);

  it("the payer does not wait when the checker decided on the refund before the API looked", async () => {
    const p = await world.pay(api);
    vi.spyOn(api.store, "saveCandidate").mockRejectedValueOnce(new Error("signer lost"));
    expect((await world.ask(api, p)).status).toBe(502);
    await world.chain.test.mine({ blocks: 3 });
    await api.service.maintain();
    await both("refunds", ["close", (await row(p)).id]);
    await until(async () => (await world.sql<{ decision: string }>("SELECT decision FROM canon_witness.payments WHERE key = $1", [p.key]))[0]?.decision, (decision) => decision === "refund");
    expect((await row(p)).status).toBe("settled");
    await api.service.maintain();
    await api.service.maintain();
    expect((await row(p)).status).toBe("refund_due");
  }, 60_000);

  it("each owner of the refund wallet can check what they are to sign, with nothing but the list and the chain", async () => {
    const payment = await due();
    const { transactionHash } = await api.service.chain.client.getTransactionReceipt({ hash: payment.transactionHash as Hex });
    await both("refunds", ["request", payment.id]);
    const typed = JSON.parse(await ok("alice", "refunds", ["prepare", payment.id]));
    const [typedFile, listFile] = [`${world.primary.base}/typed.json`, `${world.primary.base}/list.json`];
    writeFileSync(listFile, listText(list));
    const look = (value: unknown, args: string[] = [payment.authorizationKey, transactionHash], pin = pinText(list)) => {
      writeFileSync(typedFile, JSON.stringify(value));
      return spawnCli("operator", ["check-refund", typedFile, ...args, listFile], { NODE_ENV: "test", ORACLE_PRIVATE_KEY: key(2), RPC_URL: world.env.RPC_URL as string, TEST_USDG_CODE: code, OPERATOR_LIST: pin });
    };
    const other = accounts.stranger.address;
    const message = (part: object) => ({ ...typed, message: { ...typed.message, ...part } });
    const another = await due();
    const cases: [unknown, RegExp, string[]?, string?][] = [
      [message({ from: other }), /from is/], [message({ to: other }), /to is/], [message({ value: "2001" }), /value is/], [message({ validAfter: "5" }), /validAfter is/], [message({ nonce: `0x${"1".repeat(64)}` }), /nonce is/],
      [message({ validBefore: String(seconds() + 2 * DAY) }), /within a day/], [message({ validBefore: "1" }), /within a day/],
      [{ ...typed, domain: { ...typed.domain, chainId: 1 } }, /not a transfer of this token/], [{ ...typed, domain: { ...typed.domain, verifyingContract: other } }, /not a transfer of this token/], [{ ...typed, primaryType: "Permit" }, /not a transfer of this token/],
      [{ ...typed, types: {} }, /not a transfer of this token/], [typed, /does not have this payment/, [payment.authorizationKey, another.transactionHash as string]], [typed, /not of this chain/, [payment.authorizationKey.replace("4663", "1"), transactionHash]],
      [typed, /is not the list/, undefined, `1:0x${"1".repeat(64)}`],
    ];
    expect(await look(typed)).toMatchObject({ code: 0, output: expect.stringMatching(/returns 2000 units[^]*was delivered/) });
    for (const [value, why, args, pin] of cases) expect(await look(value, args, pin), String(why)).toMatchObject({ code: 1, output: expect.stringMatching(why) });
    await submit(JSON.parse(await ok("alice", "refunds", ["sign", payment.id, await signature(typed)])));
    expect(await look(typed)).toMatchObject({ code: 1, output: expect.stringMatching(/was paid already/) });
  }, 100_000);

  it("the refund wallet changes only once nothing of the old one can still be paid, and then no refund is made twice", async () => {
    const [signed, untouched] = [await due(), await due()];
    for (const { id } of [signed, untouched]) await both("refunds", ["request", id]);
    const typed = JSON.parse(await ok("alice", "refunds", ["prepare", signed.id]));
    const call = JSON.parse(await ok("alice", "refunds", ["sign", signed.id, await signature(typed)]));
    const wallet = (await world.chain.deploy("Fixtures", "MockMultisig", [owners.map((o) => o.address), 2n])).toLowerCase() as Hex;
    const next: OperatorList = { ...list, version: 2, previous: pinOf(list).hash, terms: { ...list.terms, refundWallet: wallet } };
    const file = `${world.primary.base}/next.json`;
    writeFileSync(file, listText(next));
    await refused(new RegExp(`refund of payment ${signed.id} is neither paid nor expired`), "alice", "operator", ["propose", file]);
    // The second operator's command looks as well.
    const asked = await request(world.sql, "list", "2", { payload: listText(next) });
    await refused(/neither paid nor expired/, "bob", "witness", ["approve", asked, "--list", pinText(next)]);
    await submit(call);
    await ok("bob", "witness", ["approve", numberIn(await ok("alice", "operator", ["propose", file])), "--list", pinText(next)]);
    expect((await newest(world.sql))!.terms.refundWallet).toBe(wallet);
    list = next;
    // What was agreed for the old wallet does not count for the new one.
    await refused(/Two people have to agree first/, "alice", "refunds", ["prepare", untouched.id]);
    await both("refunds", ["request", untouched.id]);
    await refused(/changed less than a day ago/, "alice", "refunds", ["prepare", untouched.id]);
    await world.chain.test.setNextBlockTimestamp({ timestamp: BigInt(seconds() + DAY + 600) });
    await world.chain.test.mine({ blocks: 3 });
    expect(JSON.parse(await ok("alice", "refunds", ["prepare", untouched.id])).message.from.toLowerCase()).toBe(wallet);
    // The owners of the old wallet had paid it after all, outside the tools.
    const nonce = refundNonce(list.deployment, untouched.authorizationKey);
    const message = { from: world.refundWallet, to: untouched.payer as Hex, value: BigInt(untouched.amountUnits), validAfter: 0n, validBefore: BigInt(seconds() + 9 * DAY), nonce };
    await world.chain.send("MockUSDG", "MockUSDG", USDG, "transferWithAuthorization", [message.from, message.to, message.value, 0n, message.validBefore, nonce, await signature({ ...typed, message: { ...message, value: String(message.value), validBefore: String(message.validBefore) } })]);
    await world.chain.test.mine({ blocks: 3 });
    expect(await world.chain.read("MockUSDG", "MockUSDG", USDG, "authorizationState", [world.refundWallet, nonce])).toBe(true);
    await refused(/An earlier refund wallet, .*, has used the authorization/, "alice", "refunds", ["prepare", untouched.id]);
  }, 120_000);
});
