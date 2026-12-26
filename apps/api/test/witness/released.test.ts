// The whole way of a paid response with both keepers: the real API, databases, witness, checker, keepers and commands, a local
// chain and a local register. A mock multisig with software keys stands in for the refund wallet.
import { mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { type KeeperClient, type Proposal, type ReleasedEnvelope, canonicalJson, contentHash, journalTypedData, listText, paymentId, randomNonce, readJournal, recoverResponse, sealText, signEnvelope, usdgCode, verifyPaidResponse } from "@canon/core";
import { type Hex, concat, createWalletClient, http } from "viem";
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { loadConfig } from "../../src/config.js";
import { deliveredSchema } from "../../src/docs.js";
import { Refunds } from "../../src/refunds.js";
import type { ReleaseRequest } from "../../src/release.js";
import { type Payment, authorizeAs, send } from "../attacks/client.js";
import { type Api, USDG, accounts, key } from "../harness.js";
import { spawnCli } from "./cli.js";
import { HAS_CLUSTERS } from "./cluster.js";
import { agree, change, operatorEnv, pinOf } from "./operators.js";
import { type World, createWorld, until } from "./world.js";

const PRICE = 2000n;
const secretOf = (p: Payment) => p.headers["x-canon-retrieval-nonce"] as Hex;

describe.skipIf(!HAS_CLUSTERS)("a paid response that both keepers have on record", () => {
  let world: World;
  let api: Api;
  let folder: string;
  let wallet: Hex;
  let code: Hex;
  beforeAll(async () => {
    world = await createWorld({ keepers: true });
    wallet = world.refundWallet.toLowerCase() as Hex;
    await world.chain.send("MockUSDG", "MockUSDG", USDG, "mint", [wallet, 1_000_000n]);
    code = await usdgCode((await import("@canon/core")).createChain({ ...(await import("../../src/config.js")).loadConfig({}).chain, rpcUrl: world.chain.rpcUrl }).client, USDG);
    folder = mkdtempSync(join(tmpdir(), "canon-operators-"));
  }, 120_000);
  beforeEach(async () => void (api = await world.start()), 60_000);
  afterEach(async () => {
    vi.restoreAllMocks();
    await world.stopAll();
    await world.judge();
  });
  afterAll(async () => {
    await world?.close();
    if (folder) rmSync(folder, { recursive: true, force: true });
  }, 60_000);

  const run = (who: string, command: string, args: string[], env: Record<string, string> = {}) => spawnCli(command, args, {
    NODE_ENV: "test", ORACLE_PRIVATE_KEY: key(2), RPC_URL: world.env.RPC_URL as string, RPC_URL_SECOND: (world.env.RPC_URL as string).replace("127.0.0.1", "localhost"), KEEPER_URLS: world.keepers.urls.join(), CHECKER_URL: world.env.CHECKER_URL as string,
    DATABASE_URL: world.primary.url(), WITNESS_OPERATOR_URL: world.witness.url(who), TEST_USDG_CODE: code, ...operatorEnv(who, world.list), ...env,
  }, folder);
  const ok = async (...args: Parameters<typeof run>) => {
    const { code: exit, output } = await run(...args);
    if (exit) throw new Error(output);
    return output;
  };
  const refused = async (why: RegExp, ...args: Parameters<typeof run>) => expect(await run(...args)).toMatchObject({ code: 1, output: expect.stringMatching(why) });
  const numberIn = (output: string) => /approve (\d+)/.exec(output)![1] as string;
  const fileIn = (output: string) => /operator cosign (\S+)/.exec(output)![1] as string;
  const row = async (p: Payment) => (await api.store.findPayment({ authorizationKey: p.key }))!;
  const rules = () => api.service.releaser!.rules();
  const check = async (body: unknown) => verifyPaidResponse(body, { rules: await rules(), client: api.service.chain.client as never });
  const served = async () => {
    const p = await world.pay(api);
    const answer = await world.ask(api, p);
    expect(answer.status, answer.text).toBe(200);
    return { p, ...answer };
  };
  /** Until it takes payments again. */
  const paying = () => until(async () => world.pay(api).then((p) => world.ask(api, p)).then(({ status }) => status, () => 0), (status) => status === 200);
  const due = async () => {
    const p = await world.pay(api);
    vi.spyOn(api.store, "saveCandidate").mockRejectedValueOnce(new Error("signer lost"));
    expect((await world.ask(api, p)).status).toBe(502);
    await world.chain.test.mine({ blocks: 3 });
    await api.service.maintain();
    const { id } = await row(p);
    await ok("bob", "witness", ["approve", numberIn(await ok("alice", "refunds", ["close", id]))]);
    await until(async () => (await api.service.maintain(), (await row(p)).status), (s) => s === "refund_due");
    return { p, id };
  };
  const owners = (typed: any, by = [accounts.deployer, accounts.oracle]) => {
    const message = { ...typed.message, value: BigInt(typed.message.value), validAfter: BigInt(typed.message.validAfter), validBefore: BigInt(typed.message.validBefore) };
    return Promise.all([...by].sort((a, b) => (a.address.toLowerCase() < b.address.toLowerCase() ? -1 : 1)).map((o) => o.signTypedData({ ...typed, message }))).then(concat);
  };

  it("two operators with keys of their own complete a refund, and it takes every step", async () => {
    const { p, id } = await due();
    await ok("bob", "witness", ["approve", numberIn(await ok("alice", "refunds", ["request", id]))]);
    // The witness agreed. That alone gives the owners nothing to sign.
    await refused(/have to record it first/, "alice", "refunds", ["prepare", id]);
    await refused(/Set KEEPER_URLS/, "alice", "refunds", ["prepare", id], { KEEPER_URLS: "" });
    const file = fileIn(await ok("alice", "operator", ["record", p.key]));
    await refused(/another person/, "alice", "operator", ["cosign", file]);
    // Changed on the way from one to the other.
    const draft = JSON.parse(readFileSync(file, "utf8"));
    const forged = join(folder, "forged.json");
    writeFileSync(forged, JSON.stringify({ ...draft, agreed: { ...draft.agreed, statement: { ...draft.agreed.statement, payer: accounts.stranger.address.toLowerCase() } } }));
    await refused(/your own look gives something else/, "bob", "operator", ["cosign", forged]);
    expect(await ok("bob", "operator", ["cosign", file])).toMatch(/on record/);
    const [first] = world.keepers.clients;
    await until(() => first.refundReceipt(paymentId(p.key)), (a) => a.ok && a.register !== null);
    await refused(/No finalized block has this refund/, "alice", "refunds", ["prepare", id]);
    await world.chain.test.mine({ blocks: 3 });
    const typed = JSON.parse(await ok("alice", "refunds", ["prepare", id]));

    // An owner looks without any of CANON's servers but the keepers.
    const [typedFile, listFile] = [join(folder, "typed.json"), join(folder, "list.json")];
    writeFileSync(typedFile, JSON.stringify(typed));
    writeFileSync(listFile, listText(world.list));
    const { transactionHash } = await row(p);
    const own = ["check-refund", typedFile, p.key, transactionHash as string, listFile];
    const alone = { DATABASE_URL: "", WITNESS_OPERATOR_URL: "", CHECKER_URL: "" };
    expect(await ok("carol", "operator", own, alone)).toMatch(/refund as its only outcome/);
    await refused(/Set KEEPER_URLS/, "carol", "operator", own, { ...alone, KEEPER_URLS: "" });
    await refused(/must be another provider/, "carol", "operator", own, { ...alone, RPC_URL_SECOND: world.env.RPC_URL as string });

    const { to, data } = JSON.parse(await ok("alice", "refunds", ["sign", id, await owners(typed)]));
    const hash = await createWalletClient({ account: accounts.stranger, transport: http(world.chain.rpcUrl) }).sendTransaction({ to, data, chain: null });
    await world.chain.test.waitForTransactionReceipt({ hash });
    await world.chain.test.mine({ blocks: 3 });
    expect(JSON.parse(await ok("alice", "refunds", ["check", id]))).toMatchObject({ status: "refunded" });
    await api.service.maintain();
    expect((await world.ask(api, p)).body.error.code).toBe("REFUND_DUE");
  }, 120_000);

  it("a payment whose response is on record cannot be refunded, whatever the witness is made to say", async () => {
    const { p, text } = await served();
    expect(await check(JSON.parse(text))).toMatchObject({ status: "valid", payment: { amount: PRICE } });
    await world.chain.test.mine({ blocks: 3 });
    await refused(/no decision for a refund/, "alice", "operator", ["record", p.key]);
    // Somebody with every right there changes the witness. The commands read its signed history first, so it stops here.
    await refused(/./, "alice", "refunds", ["request", (await row(p)).id]);
    // Suppose that it got past that. The operator's own look at the keepers refuses, and so do the keepers, whoever signs.
    const config = loadConfig({ ...world.env, NODE_ENV: "test", ORACLE_PRIVATE_KEY: key(2) });
    const { chain } = api.service;
    const statement = (decision: string) => new Refunds(config, chain, api.store, async (text, values) => (await world.witness.sql(text, values, "alice")).map((known: any) => ("decision" in known ? { ...known, decision } : known)) as never,
      { current: world.list, refund: () => null, refunds: [], vaults: [], wallets: [] }, code, { keepers: world.keepers.clients, pin: pinOf(world.list), chains: [chain, chain] }).statement(p.key);
    await expect(statement("response")).rejects.toThrow(/no decision for a refund/);
    await expect(statement("refund")).rejects.toThrow(/keepers have a response on record/);
    const { createIntruder } = await import("./intruder.js");
    expect(await (await createIntruder(world)).refund(p)).toMatchObject({ ok: false, why: expect.stringMatching(/a response is on record/) });
  }, 60_000);

  it("nobody new is charged unless both keepers answer, and what was paid is answered once they are back", async () => {
    for (const i of [0, 1] as const) {
      const [before, open] = [await world.pay(api), await world.pay(api)];
      // One of them is taken, and then a keeper goes away.
      const { store } = api;
      const save = store.saveCandidate.bind(store);
      vi.spyOn(store, "saveCandidate").mockImplementationOnce(async (...args) => (await world.keepers.stop(i), save(...args)));
      expect((await world.ask(api, before)).status).not.toBe(200);
      expect(await world.isSpent(before)).toBe(true);
      await until(async () => (await world.ask(api, open)).status, (s) => s === 503);
      expect(await world.isSpent(open)).toBe(false);
      await world.keepers.start(i);
      await world.keepers.ready();
      const answer = await until(() => world.ask(api, before), (a) => a.status === 200);
      expect(await check(answer.body)).toMatchObject({ status: "valid" });
      expect((await until(() => world.ask(api, open), (a) => a.status === 200)).status).toBe(200);
    }
  }, 120_000);

  it("the payer gets the text with the API, the checker and both databases off", async () => {
    const { p, body, text } = await served();
    // What /openapi.json publishes allows exactly this.
    expect(deliveredSchema.safeParse(body)).toMatchObject({ success: true });
    expect(deliveredSchema.safeParse({ ...body, release: { ...body.release, more: 1 } })).toMatchObject({ success: false });
    // One that was lost on the way: on record, and never sent.
    const lost = await world.pay(api);
    vi.spyOn(api.store, "recordRelease").mockRejectedValue(new Error("process died"));
    expect((await world.ask(api, lost)).status).not.toBe(200);
    const known = await rules();
    const { client } = api.service.chain;
    await world.stop(api);
    await world.stopChecker();
    for (const [paid, was] of [[p, body], [lost, null]] as const) {
      const [first, second] = world.keepers.clients;
      const found = await recoverResponse(first, { key: paid.key, secret: secretOf(paid) }, second);
      expect(await verifyPaidResponse(found, { rules: known, client: client as never })).toMatchObject({ status: "valid" });
      if (was) expect(found).toEqual(was);
    }
    await world.restartChecker();
    // And the API sends exactly the same afterwards.
    vi.restoreAllMocks();
    api = await world.start();
    expect((await world.ask(api, p)).text).toBe(text);
    expect((await world.ask(api, lost)).status).toBe(200);
  }, 90_000);

  it("the process dies before or after each step: the same one response comes in the end", async () => {
    const steps: [string, (p: Payment) => void][] = [
      ["before the text is saved", () => void vi.spyOn(api.store, "saveCandidate").mockRejectedValueOnce(new Error("died"))],
      ["after the text is saved", () => { const { store } = api; const real = store.saveCandidate.bind(store); vi.spyOn(store, "saveCandidate").mockImplementationOnce(async (...a) => (await real(...a), Promise.reject(new Error("died")))); }],
      ["after the decision", () => void vi.spyOn(api.store, "recordSigned").mockRejectedValueOnce(new Error("died"))],
      ["before the keepers are asked", () => void vi.spyOn(api.service.releaser!, "release").mockRejectedValueOnce(new Error("died"))],
      ["before the checker confirms", () => void vi.spyOn(api.service.releaser!.options, "confirm").mockRejectedValueOnce(new Error("died"))],
      ["after the checker confirmed", () => { const { options } = api.service.releaser!; const real = options.confirm; vi.spyOn(options, "confirm").mockImplementationOnce(async (r) => (await real(r), Promise.reject(new Error("died")))); }],
      ["after the first keeper recorded it, and its answer was lost", () => { const [first] = api.service.releaser!.options.keepers; const real = first.respond; vi.spyOn(first, "respond").mockImplementationOnce(async (...a) => (await real(...a), Promise.reject(new Error("died")))); }],
      ["before the second keeper is asked", () => void vi.spyOn(api.service.releaser!.options.keepers[1], "recorded").mockRejectedValueOnce(new Error("died"))],
      ["after both signed", () => void vi.spyOn(api.service.releaser!, "verify").mockRejectedValueOnce(new Error("died"))],
      ["before the release is saved", () => void vi.spyOn(api.store, "recordRelease").mockRejectedValueOnce(new Error("died"))],
      ["after the release is saved", () => { const { store } = api; const real = store.recordRelease.bind(store); vi.spyOn(store, "recordRelease").mockImplementationOnce(async (...a) => (await real(...a), Promise.reject(new Error("died")))); }],
    ];
    for (const [name, die] of steps) {
      const p = await world.pay(api);
      die(p);
      expect((await world.ask(api, p)).status, name).not.toBe(200);
      vi.restoreAllMocks();
      const answer = await until(() => world.ask(api, p), (a) => a.status === 200);
      expect(await check(answer.body), name).toMatchObject({ status: "valid" });
      expect((await world.ask(api, p)).text, name).toBe(answer.text);
    }
  }, 180_000);

  it("the checker confirms only the response that the witness decided on, for the payment that was made, and that its payer can open", async () => {
    const asked = vi.spyOn(api.service.releaser!.options, "confirm");
    const { p } = await served();
    const { p: elsewhere } = await served();
    const [genuine, others] = asked.mock.calls.map(([request]) => request) as [ReleaseRequest, ReleaseRequest];
    asked.mockRestore();
    const { release } = world.checker!.checker;
    const place = { deployment: world.list.deployment, chainId: world.list.chainId };
    /** Whoever has the API's key can sign any proposal. */
    const ask = async (change: Partial<ReleaseRequest> = {}, proposed: Partial<Proposal> = {}, by = accounts.oracle) => {
      const proposal = { ...genuine.proposal, ...proposed };
      const answer = await release({ ...genuine, proposal, apiSignature: await by.signTypedData(journalTypedData("Proposal", place, proposal) as never), ...change });
      return answer.done ? "confirmed" : answer.why;
    };
    expect(await ask()).toBe("confirmed");
    expect(await ask({}, {}, accounts.stranger)).toMatch(/the API did not sign/);
    for (const name of ["payment", "content", "cipher"] as const) expect(await ask({}, { [name]: contentHash("x") }), name).toMatch(/about something else/);
    const now = Math.floor(Date.now() / 1000);
    expect(await ask({}, { issuedAt: now - 700, expiresAt: now - 100 })).toMatch(/not from now/);
    expect(await ask({}, { issuedAt: now + 500, expiresAt: now + 800 })).toMatch(/not from now/);
    // Another text for the same payment, in every other way as it should be.
    const { attestation: _, ...payload } = JSON.parse(genuine.text);
    const invented = await signEnvelope({ ...payload, data: { ...payload.data, nativeBalance: { ...payload.data.nativeBalance, decimal: "1", units: "1000000000000000000" } } }, { chainId: 4663, ttlSeconds: 300, nonce: randomNonce(), payment: { transactionHash: JSON.parse(genuine.text).attestation.paymentTransactionHash, authorizationNonce: p.payload.payload.authorization.nonce as Hex }, now: new Date() }, accounts.oracle);
    const text = canonicalJson(invented);
    const sealed = await sealText(text, genuine.secret, paymentId(p.key));
    expect(await ask({ text, sealed }, { content: contentHash(text), cipher: contentHash(sealed) })).toMatch(/the witness decided something else/);
    // A payment that nobody decided on.
    const unknown = await world.pay(api);
    expect(await ask({ key: unknown.key }, { payment: paymentId(unknown.key) })).toMatch(/the witness decided something else/);
    // The payer has to be able to open it, with the secret that the payment was made from.
    expect(await ask({ secret: others.secret })).toMatch(/not made from this secret/);
    expect(await ask({ binding: { ...genuine.binding, epoch: "99" } })).toMatch(/not made from this secret/);
    const shut = await sealText(genuine.text, others.secret, paymentId(p.key));
    expect(await ask({ sealed: shut }, { cipher: contentHash(shut) })).toMatch(/could not open/);
    const false_ = await sealText(others.text, genuine.secret, paymentId(p.key));
    expect(await ask({ sealed: false_ }, { cipher: contentHash(false_) })).toMatch(/could not open/);
    expect(await ask({}, { endpoint: "/v1/quote" })).toMatch(/not one for this payment/);
    expect(elsewhere.key).not.toBe(p.key);
    expect(await ask()).toBe("confirmed");
  }, 60_000);

  it("the API sends nothing that the payer's own check would refuse", async () => {
    const p = await world.pay(api);
    vi.spyOn(api.service.releaser!, "verify").mockResolvedValueOnce({ status: "invalid", reason: "a test" });
    expect((await world.ask(api, p)).body.error.code).toBe("PAYMENT_HELD");
    expect(await check((await until(() => world.ask(api, p), (a) => a.status === 200)).body)).toMatchObject({ status: "valid" });
  }, 60_000);

  it("a reorganization takes the register entry of a response back: the payer asks again, and gets one that counts", async () => {
    const p = await world.pay(api);
    vi.spyOn(api.service.releaser!, "release").mockRejectedValueOnce(new Error("died"));
    expect((await world.ask(api, p)).status).not.toBe(200);
    vi.restoreAllMocks();
    await world.chain.test.mine({ blocks: 3 });
    const was = await world.chain.test.snapshot();
    const { body, text } = await world.ask(api, p);
    expect(await check(body)).toMatchObject({ status: "valid" });
    expect((await send(api, p.headers)).text).toBe(text);
    await world.chain.test.revert({ id: was });
    await world.chain.test.increaseTime({ seconds: 30 });
    await world.chain.test.mine({ blocks: 1 });
    const again = await until(() => send(api, p.headers), (a) => a.status === 200);
    expect(await check(again.body)).toMatchObject({ status: "valid" });
    const [{ release: before, ...one }, { release: after, ...two }] = [body, again.body] as [ReleasedEnvelope, ReleasedEnvelope];
    expect(two).toEqual(one);
    expect(after!.register.transaction).not.toBe(before!.register.transaction);
    expect({ ...after, register: null }).toEqual({ ...before, register: null });
  }, 60_000);

  it("a hundred requests for ten payments at once: one response each, and nobody stops", async () => {
    const paid = await Promise.all(Array.from({ length: 10 }, () => world.pay(api)));
    await Promise.all(paid.flatMap((p) => Array.from({ length: 10 }, () => world.ask(api, p))));
    for (const p of paid) expect(await check((await until(() => world.ask(api, p), (a) => a.status === 200)).body)).toMatchObject({ status: "valid" });
    for (const client of world.keepers.clients) expect((await client.state()).frozen).toBeNull();
    expect(world.checker!.checker.status).toBe("active");
  }, 90_000);

  it("a payment that was not made from the payer's secret gets no response, because nobody could ever read it", async () => {
    const p = await world.pay(api);
    const stranger = { ...p, headers: { ...p.headers, "x-canon-retrieval-nonce": `0x${"12".repeat(32)}` } };
    const answer = await world.ask(api, stranger);
    expect(answer.status).not.toBe(200);
    // A wallet with code of its own signs like any other.
    const contract = await world.chain.deploy("Fixtures", "MockWallet", []).catch(() => null);
    if (contract) expect((await world.ask(api, await authorizeAs(contract, api))).status).not.toBe(500);
  }, 60_000);

  it("new lists reach the keepers, one operator can stop them, and two with the checker let them go on", async () => {
    const [first] = world.keepers.clients;
    const next = await change((text, values, login) => world.sql(text, values ?? [], login), (list) => ({ terms: { ...list.terms, vaults: [...list.terms.vaults, accounts.stranger.address.toLowerCase() as Hex] } }));
    // The API reads the new list first, and takes nothing meanwhile.
    await paying();
    const before = await served(); // Under the older list, which both keepers still have.
    expect(await check(before.body)).toMatchObject({ status: "valid" });
    expect(await ok("alice", "operator", ["publish"], { OPERATOR_LIST: `1:${pinOf(world.list).hash}` })).toMatch(/1 lists were new/);
    await until(() => world.keepers.clients[1].state(), (s) => s.listHash === contentHash(listText(next)));
    expect(await ok("alice", "operator", ["publish"])).toMatch(/0 lists/);

    expect(await ok("carol", "operator", ["stop", "a", "rehearsal"])).toMatch(/are stopped/);
    await until(() => world.keepers.clients[1].state(), (s) => s.frozen !== null);
    await expect(world.pay(api)).rejects.toThrow(); // It does not even say what to pay.
    const file = fileIn(await ok("alice", "operator", ["reopen"]));
    expect(await ok("bob", "operator", ["cosign", file])).toMatch(/goes on/);
    expect(await first.state()).toMatchObject({ frozen: null, epoch: 2 });
    await until(() => world.keepers.clients[1].state(), (s) => s.epoch === 2);
    await world.ready(api);
    expect(await check((await until(() => world.ask(api, before.p), (a) => a.status === 200)).body)).toMatchObject({ status: "valid" });
    await served();
    const read = await readJournal(first, pinOf(world.list));
    expect(read.journal.rules).toHaveLength(2);

    // Settings can name a newer list than the journal began with, as they must after a key was revoked.
    expect((await readJournal(first, pinOf(next))).journal.untrusted).toBeNull();
    await expect(readJournal(first, { ...pinOf(next), hash: contentHash("another") })).rejects.toThrow(/another list than the one to trust/);
    await expect(readJournal(first, { version: 3, hash: contentHash("later") })).rejects.toThrow(/has to be published first/);
    const { keepers } = world;
    const pinned = async (pin: { version: number; hash: Hex }) => {
      for (const i of [0, 1] as const) await keepers.stop(i), (keepers.change[i] = { pin }), await keepers.start(i);
      await keepers.ready();
    };
    await pinned(pinOf(next));
    await world.restartChecker({ pin: pinOf(next) });
    await paying();
    expect(world.checker!.checker.status).toBe("active");
    // One that is not published yet: nothing is signed, nobody is charged, and nobody is stopped for good.
    const third = await change((text, values, login) => world.sql(text, values ?? [], login), (list) => ({ terms: list.terms }));
    await pinned(pinOf(third));
    await until(() => first.state(), (s) => s.waits !== null);
    await expect(world.pay(api)).rejects.toThrow();
    await ok("alice", "operator", ["publish"]);
    await paying();
    expect(await first.state()).toMatchObject({ frozen: null, waits: null });
    expect(readdirSync(folder).filter((name) => name.startsWith("journal-")).length).toBeGreaterThan(0);
  }, 120_000);
});

describe.skipIf(!HAS_CLUSTERS)("records go back, in every combination", () => {
  let world: World;
  let n = 0;
  beforeAll(async () => void (world = await createWorld({ keepers: true })), 120_000);
  afterAll(() => world?.close(), 60_000);
  const places = ["primary", "witness", "keeper 1", "keeper 2"];
  const sets = Array.from({ length: 15 }, (_, i) => places.filter((__, bit) => (i + 1) & (1 << bit)));

  it.each(sets.map((set) => [set.join(" + "), set] as const))("%s", async (_, set) => {
    const { keepers } = world;
    let api = await world.start(/./);
    await world.ready(api);
    const served = async () => {
      const p = (await until(() => world.pay(api).catch(() => null), (made) => made !== null)) as Payment;
      const answer = await until(() => world.ask(api, p), (a) => a.status === 200);
      return { p, text: answer.text, body: answer.body as ReleasedEnvelope };
    };
    const before = await served();
    const file = `all${n++}`;
    await Promise.all([world.primary.dump(file), world.witness.dump(file), keepers.backup(0, `${file}a`), keepers.backup(1, `${file}b`)]);
    const after = await served();
    const known = await api.service.releaser!.rules();
    const { client } = api.service.chain;
    await world.stop(api);
    await world.stopChecker();
    if (set.includes("primary")) await world.primary.restoreDump(file);
    if (set.includes("witness")) await world.witness.restoreDump(file);
    const lost = ([0, 1] as const).filter((i) => set.includes(places[i + 2] as string));
    for (const i of lost) await keepers.restore(i, `${file}${"ab"[i]}`);
    for (const i of lost) await keepers.start(i);

    // Whoever controls the API and the checker now asks for another response, and two operators who believe them for a refund.
    const { createIntruder } = await import("./intruder.js");
    const intruder = await createIntruder(world);
    for (const answer of [await intruder.respond(after.p, after.body), await intruder.refund(after.p)]) expect(answer.ok ? "a second outcome" : "refused").toBe("refused");
    if (lost.length === 2) await until(() => Promise.all(keepers.clients.map((c) => c.state())), ([a, b]) => a!.frozen !== null && b!.frozen !== null);
    else {
      await keepers.ready();
      expect((await keepers.clients[0].state()).frozen).toBeNull();
    }
    // What the payer has stays good. There is one entry about this payment, for everyone to see.
    expect(await verifyPaidResponse(after.body, { rules: known, client: client as never })).toMatchObject({ status: "valid" });
    expect(await intruder.publicOutcomes(after.p)).toEqual(["response"]);

    // Bring it back, so that the next combination starts from a working system.
    if (lost.length === 2) expect(await intruder.reopen()).toMatchObject({ ok: true });
    if (set.includes("witness")) await world.putBack();
    else await world.restartChecker();
    // Only the keepers have the decision now. The checker stops them, and two operators agree that it stands.
    if (set.includes("primary") && set.includes("witness") && lost.length < 2) {
      await until(() => Promise.all(keepers.clients.map((c) => c.state())), ([a, b]) => a!.frozen !== null && b!.frozen !== null);
      expect(await intruder.reopen(world.env.CHECKER_URL as string)).toMatchObject({ ok: true });
    }
    if (lost.length === 2) for (const answer of [await intruder.respond(after.p, after.body), await intruder.refund(after.p)]) expect(answer.ok).toBe(false);
    api = await world.start(/./);
    await world.ready(api);
    const old = await until(() => world.ask(api, before.p), (a) => a.status === 200 || a.status === 409);
    if (old.status === 200) expect(old.text).toBe(before.text);
    const again = await world.ask(api, after.p);
    if (again.status === 200) expect(JSON.parse(again.text).attestation).toEqual(after.body.attestation);
    // Whatever our own records have lost, the payer gets the same text from the keepers.
    if (lost.length < 2) expect(await recoverResponse(keepers.clients[0], { key: after.p.key, secret: secretOf(after.p) }, keepers.clients[1])).toEqual(after.body);
    await served();
    await world.stop(api);
    await world.judge();
  }, 120_000);

  it("our records and the witness go back to just before a decision: it is the same again, and the checker confirms no other", async () => {
    const { keepers } = world;
    let api = await world.start(/./);
    await world.ready(api);
    const p = (await until(() => world.pay(api).catch(() => null), (made) => made !== null)) as Payment;
    vi.spyOn(api.store, "saveCandidate").mockRejectedValueOnce(new Error("died"));
    expect((await world.ask(api, p)).status).not.toBe(200);
    await Promise.all([world.primary.dump("undecided"), world.witness.dump("undecided")]);
    const { body } = await until(() => world.ask(api, p), (a) => a.status === 200);
    await world.stop(api);
    await world.stopChecker();
    await world.primary.restoreDump("undecided");
    await world.witness.restoreDump("undecided");
    await world.putBack();
    const { createIntruder } = await import("./intruder.js");
    const intruder = await createIntruder(world);
    await until(() => Promise.all(keepers.clients.map((c) => c.state())), ([a, b]) => a!.frozen !== null && b!.frozen !== null);
    expect(await intruder.reopen(world.env.CHECKER_URL as string)).toMatchObject({ ok: true });
    api = await world.start(/./);
    await world.ready(api);
    // Two operators looked at it, and let the payment go on.
    await agree((text, values, login) => world.sql(text, values ?? [], login), "release", p.key);

    // An API that does not ask the keepers, and would sign another one, because what it knows of the first is different.
    vi.spyOn(api.service.releaser!, "recorded").mockResolvedValue(null);
    await world.chain.test.mine({ blocks: 3 });
    await world.primary.sql("UPDATE payments SET read_at = read_at + 1000 WHERE authorization_key = $1", [p.key]);
    expect((await world.ask(api, p)).status).not.toBe(200);
    expect(await world.checker!.checker.confirm(p.key, { text: (await api.store.findCandidate((await proposed(p.key)).split(" ")[1] as string))!.envelope })).toMatchObject({ done: false, waits: false, why: expect.stringMatching(/have a response on record for this payment, and this is something else/) });
    vi.restoreAllMocks();
    expect((await until(() => world.ask(api, p), (a) => a.status === 200)).body).toEqual(body);
    await world.stop(api);
    await world.judge();
  }, 120_000);
  it("the checker stops a keeper that went back or was changed, and confirms no response to what the keepers have refunded", async () => {
    const api = await world.start();
    const { createIntruder } = await import("./intruder.js");
    const intruder = await createIntruder(world);
    const [first] = world.keepers.clients;
    const { checker } = world.checker!;
    await until(() => world.pay(api).then((p) => world.ask(api, p)).then(({ status }) => status, () => 0), (status) => status === 200);
    await checker.compare();
    const stopped = async (which: 0 | 1, why: RegExp, lie: (keeper: KeeperClient) => void) => {
      lie(checker.options.keepers![which]);
      await checker.compare().catch(() => {});
      vi.restoreAllMocks();
      expect((await first.state()).frozen, String(why)).toMatch(why);
      expect(await intruder.reopen(world.env.CHECKER_URL as string)).toMatchObject({ ok: true });
      // The second one hears of both a moment later. Before that it is not stopped either, and what it says about itself is old.
      await until(() => Promise.all(world.keepers.clients.map((c) => c.state())), ([a, b]) => a!.frozen === null && a!.head === b!.head);
      await checker.compare();
      await world.ready(api);
    };
    // The keeper answers as if it had been restored, or as if somebody had changed its last entry.
    for (const which of [0, 1] as const) for (const change of [{ seq: 1 }, { head: contentHash("x") }]) await stopped(which, /went back or was changed/, (keeper) => {
      const real = keeper.state;
      vi.spyOn(keeper, "state").mockImplementation(async () => ({ ...(await real()), ...change }));
    });
    // Or it has one more, which nobody signed, or which the other keeper never had.
    for (const [kind, body, why] of [["refund", "{}", /cannot be believed/], ["freeze", '{"reason":"a test"}', /different histories/]] as const) {
      const { journal, state } = await readJournal(first, pinOf(world.list));
      const more = journal.next(kind, kind === "refund" ? contentHash("x") : "", "forged", body);
      await stopped(1, why, (keeper) => {
        vi.spyOn(keeper, "state").mockResolvedValue({ ...state, number: 2, seq: more.seq, head: more.head, frozen: kind === "freeze" ? "a test" : null });
        const real = keeper.entries;
        let asked = 0;
        vi.spyOn(keeper, "entries").mockImplementation(async (after) => {
          // A checker that did not refuse it would ask for it for ever. Then this test fails instead of waiting.
          if (after === journal.seq && ++asked > 5) throw new Error("the checker asks for the same entry again and again");
          return after === journal.seq ? [more] : real(after);
        });
      });
    }

    // As if the witness had lost its decision for a refund.
    const p = await world.pay(api);
    vi.spyOn(api.store, "saveCandidate").mockRejectedValueOnce(new Error("died"));
    expect((await world.ask(api, p)).status).not.toBe(200);
    expect(await intruder.refund(p)).toMatchObject({ ok: true });
    vi.spyOn(api.service.releaser!, "recorded").mockResolvedValue(null);
    expect((await world.ask(api, p)).status).not.toBe(200);
    expect(await checker.confirm(p.key, { text: (await api.store.findCandidate((await proposed(p.key)).split(" ")[1] as string))!.envelope })).toMatchObject({ done: false, waits: false, why: expect.stringMatching(/have a refund on record/) });
    vi.restoreAllMocks();
    await world.stop(api);
  }, 120_000);
  const proposed = async (key: string) => (await world.witness.sql<{ data: string }>("SELECT data FROM canon_witness.intents WHERE key = $1", [key]))[0]!.data;
});
