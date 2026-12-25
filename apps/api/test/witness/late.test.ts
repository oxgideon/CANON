// M-2b: a payment that was taken, although CANON stopped before the witness knew of it. Real API, chain and Postgres.
import { type Verdict, claimOf, createChain, judge } from "@canon/core";
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from "vitest";
import { loadConfig } from "../../src/config.js";
import type { PaymentRow } from "../../src/db/store.js";
import { type Api, USDG, accounts, key } from "../harness.js";
import { lies } from "../attacks/claims.js";
import { type Payment, submitDirectly } from "../attacks/client.js";
import { type RpcCall, rpcProxy } from "../attacks/rpc-proxy.js";
import { spawnCli } from "./cli.js";
import { HAS_CLUSTERS, Server } from "./cluster.js";
import { readFileSync } from "node:fs";
import pg from "pg";
import { WITNESS_VERSION, examine, migrate } from "../../src/witness-schema.js";
import { agree, start } from "./operators.js";
import { PARTIES, standIn } from "./stand-in.js";
import { approve, confirm, everything, installV1, now, populate, rawApi, request, sqlOn } from "./v1.js";
import { type World, createWorld, sleep, stopBeforeRegistering, until } from "./world.js";

const DAY = 86_400_000;

describe.skipIf(!HAS_CLUSTERS)("M-2b: late payment registration", () => {
  let world: World;
  /** Two RPC providers, that can each fail or lie on their own. */
  let first: Awaited<ReturnType<typeof rpcProxy>>;
  let second: Awaited<ReturnType<typeof rpcProxy>>;
  beforeAll(async () => {
    world = await createWorld();
    [first, second] = [await rpcProxy(world.chain.rpcUrl), await rpcProxy(world.chain.rpcUrl)];
    Object.assign(world.env, { RPC_URL: first.url });
    await world.restartChecker({ chains: chains() });
  }, 90_000);
  /** Those of the checker. The API uses the first one as well. */
  const chains = () => [first, second].map(({ url }) => createChain({ ...loadConfig({}).chain, rpcUrl: url }));
  const honest = () => {
    for (const rpc of [first, second]) Object.assign(rpc, { judge: () => "pass", alter: null });
    world.proxy.fault = world.checkerProxy.fault = () => "pass";
  };
  afterEach(async () => {
    vi.restoreAllMocks();
    honest();
    await world.stopAll();
    await world.judge();
  });
  afterAll(async () => {
    await world?.close();
    first?.close();
    second?.close();
  }, 60_000);

  const row = async (api: Api, p: Payment) => (await api.store.findPayment({ authorizationKey: p.key }))!;
  const record = async (p: Payment) => (await world.sql<Record<string, any>>("SELECT * FROM canon_witness.payments WHERE key = $1", [p.key]))[0];
  const lateEntries = async (p?: Payment) => world.sql<{ data: string }>("SELECT data FROM canon_witness.history WHERE kind = 'late' AND ($1::text IS NULL OR key = $1)", [p?.key ?? null]);
  const final = () => world.chain.test.mine({ blocks: 3 });
  /** Lets the chain's clock run ahead, and takes that back afterwards, because later payments would seem expired. */
  const inTheFuture = async (seconds: number, work: () => Promise<void>) => {
    const id = await world.chain.test.snapshot();
    try {
      await world.chain.test.increaseTime({ seconds });
      await final();
      await work();
    } finally {
      await world.stopAll();
      await world.chain.test.revert({ id });
    }
  };
  /** CANON stops between its own record of a payment and the witness's. */
  const unregistered = async (api: Api) => {
    const p = await world.pay(api);
    stopBeforeRegistering(api, p.key);
    expect((await world.ask(api, p)).status).toBe(500);
    return p;
  };
  /** The same, and then somebody else submits the payment. */
  const taken = async () => {
    const before = await world.start();
    const p = await unregistered(before);
    await world.stop(before);
    const { transactionHash } = await submitDirectly(world.chain, p);
    return { p, transactionHash, api: await world.start() };
  };
  /** Asks again while the API's own check has the payment, as clients are told to. Every answer has to be true. */
  const ask = (api: Api, p: Payment) =>
    until(async () => {
      const answer = await world.ask(api, p);
      expect(await lies(world.chain, answer.status, answer.body, p)).toEqual([]);
      return answer;
    }, ({ body }) => body.error?.code !== "PAYMENT_IN_PROGRESS", 40_000);
  /** Two people looked into one payment. */
  const release = (p: Payment) => world.confirm("release", p.key);

  it("is held once it is final, whatever else operators confirm, and ends in one response after its release", async () => {
    const { p, transactionHash, api } = await taken();
    const early = await ask(api, p);
    expect([early.status, early.body.error.code]).toEqual([409, "PAYMENT_HELD"]);
    expect(await record(p)).toBeUndefined(); // It could still be undone.
    await final();
    expect((await ask(api, p)).body.error.code).toBe("PAYMENT_HELD");
    const receipt = await world.chain.test.getTransactionReceipt({ hash: transactionHash });
    expect(await record(p)).toMatchObject({ held: "unregistered", decision: null, late_transaction: transactionHash, late_block: receipt.blockNumber.toString(), late_block_hash: receipt.blockHash });
    expect(await world.sql("SELECT key, held, late_transaction FROM canon_witness.held_payments() WHERE key = $1", [p.key], "alice")).toEqual([{ key: p.key, held: "unregistered", late_transaction: transactionHash }]);
    // Confirming that nothing was lost says nothing about this one. Neither does a restart.
    await world.confirm();
    expect((await ask(api, p)).body.error.code).toBe("PAYMENT_HELD");
    await world.stop(api);
    const next = await world.start();
    await world.confirm();
    expect(await record(p)).toMatchObject({ held: "unregistered" });
    expect((await ask(next, p)).body.error.code).toBe("PAYMENT_HELD");
    await release(p);
    const served = await ask(next, p);
    expect(served.status).toBe(200);
    expect(await world.ask(next, p)).toMatchObject({ status: 200, text: served.text });
    expect(await lateEntries(p)).toHaveLength(1);
  }, 60_000);

  it("is found without the payer, and becomes a refund that is due if nobody collects it", async () => {
    const { p, api } = await taken();
    // Nobody asks again. The payment expires, and the chain moves on.
    await inTheFuture(1_000, async () => {
    for (let i = 0; i < 2; i++) await api.service.maintain();
    expect(await row(api, p)).toMatchObject({ status: "settled" });
    expect(await record(p)).toMatchObject({ held: "unregistered" });
    // Giving it up decides nothing while it is held, and the API cannot give it up alone.
    await expect(world.confirm("close", p.key)).rejects.toThrow(/is held/);
    await api.store.giveUp((await row(api, p)).id, "test");
    await api.service.maintain();
    expect([(await row(api, p)).status, (await record(p))!.decision]).toEqual(["settled", null]);
    await release(p);
    await api.store.giveUp((await row(api, p)).id, "test");
    for (let i = 0; i < 2; i++) await api.service.maintain();
    expect([(await row(api, p)).status, (await record(p))!.decision]).toEqual(["settled", null]);
    await world.confirm("close", p.key);
    // The checker looks in its own time.
    await until(async () => (await api.service.maintain(), (await row(api, p)).status), (status) => status === "refund_due");
    expect((await record(p))!.decision).toBe("refund");
    expect((await world.ask(api, p)).body.error.code).toBe("REFUND_DUE");
    });
  }, 60_000);

  it("what expires unused is void, and is never registered", async () => {
    const before = await world.start();
    const p = await unregistered(before);
    await world.stop(before);
    const api = await world.start();
    await inTheFuture(2_000, async () => {
      await api.service.maintain();
      expect([await row(api, p), await record(p)]).toEqual([null, undefined]);
    });
  }, 60_000);

  it("a reorganization before finality leaves nothing behind, and the evidence names where the payment ended up", async () => {
    const before = await world.start();
    const p = await unregistered(before);
    await world.stop(before);
    const snapshot = await world.chain.test.snapshot();
    const gone = await submitDirectly(world.chain, p);
    const api = await world.start();
    expect((await ask(api, p)).body.error.code).toBe("PAYMENT_HELD");
    await api.service.maintain();
    await world.chain.test.revert({ id: snapshot });
    expect(await record(p)).toBeUndefined();
    await world.chain.test.mine({ blocks: 2 });
    const { transactionHash } = await submitDirectly(world.chain, p);
    await final();
    await ask(api, p);
    const { blockHash } = await world.chain.test.getTransactionReceipt({ hash: transactionHash });
    expect(blockHash).not.toBe(gone.blockHash);
    expect(await record(p)).toMatchObject({ late_transaction: transactionHash, late_block_hash: blockHash });
  }, 60_000);

  it("fifty attempts at once make one record, and a second instance makes no other", async () => {
    const { p, api } = await taken();
    await final();
    const reg = { key: p.key, validBefore: Number(p.payload.payload.authorization.validBefore) };
    const all = await Promise.all([...Array.from({ length: 50 }, () => world.ask(api, p)), ...Array.from({ length: 5 }, () => api.service.maintain())]);
    expect(all.length).toBe(55);
    await until(() => world.ask(api, p), (a) => a.body.error?.code === "PAYMENT_HELD");
    expect(await lateEntries(p)).toHaveLength(1);
    expect(Number((await record(p))!.valid_before)).toBe(reg.validBefore);
    // It takes over, asks as well, and finds the same record.
    const other = await world.start(/another instance/);
    expect((await world.ask(other, p)).status).not.toBe(200);
    await world.stop(api);
    await until(() => world.status(other), (s) => s === "active");
    await Promise.all([other.service.maintain(), ...Array.from({ length: 10 }, () => world.ask(other, p))]);
    expect(await lateEntries(p)).toHaveLength(1);
  }, 60_000);

  it("a message that is lost at any point, or a process that dies there, makes one record at most, and the next try finishes", async () => {
    for (const side of ["client", "server"] as const)
      for (const width of [1, 3]) {
        const { p, api } = await taken();
        await final();
        let seen = 0;
        // Between the checker and the witness: only the checker can record a late payment.
        world.checkerProxy.fault = (from, data) => {
          if (from === "client" && data.includes("record_late(")) seen ||= 1;
          return seen && from === side && seen++ <= width ? "cut" : "pass";
        };
        await world.ask(api, p);
        expect(seen).toBeGreaterThan(0);
        world.checkerProxy.fault = () => "pass";
        // Other processes, that know only what was saved.
        await world.stop(api);
        await world.restartChecker({ chains: chains() });
        const next = await world.start();
        await until(() => world.ask(next, p), (a) => a.body.error?.code === "PAYMENT_HELD");
        expect(await lateEntries(p), `${side} ${width}`).toHaveLength(1);
        expect(await record(p)).toMatchObject({ held: "unregistered" });
        await world.stop(next);
      }
  }, 100_000);

  it("a primary database that fails between the two records loses neither", async () => {
    const { p, api } = await taken();
    await final();
    vi.spyOn(api.store, "copyWitness").mockRejectedValueOnce(new Error("our database is gone"));
    vi.spyOn(api.store, "pauseCollection").mockRejectedValueOnce(new Error("our database is gone"));
    await world.ask(api, p);
    await until(() => world.status(api), (s) => s === "active");
    await until(() => world.ask(api, p), (a) => a.body.error?.code === "PAYMENT_HELD");
    for (let i = 0; i < 2; i++) await api.service.maintain();
    expect(await lateEntries(p)).toHaveLength(1);
    expect((await row(api, p)).heldSince).not.toBeNull();
  }, 60_000);

  describe("evidence", () => {
    let p: Payment;
    let good: PaymentRow;
    let api: Api;
    /** `key`: what the payment's key would be with the changed terms, unless it says otherwise. */
    const prove = async (change: Partial<PaymentRow> = {}, all = chains()): Promise<Verdict> => {
      const t = { ...good, ...change };
      const claim = claimOf(change.authorizationKey ?? `${t.network}:${t.asset}:${t.payer}:${t.authorizationNonce}`.toLowerCase(), [t.payer, t.asset, t.payTo, t.amountUnits].join().toLowerCase(), t.validBefore);
      if (!claim) return { is: "unclear", why: "the key does not fit the terms" };
      // Asking for another chain than the providers serve is the caller's to refuse, as the checker does.
      if (claim.chainId !== 4663) return { is: "unclear", why: "another chain" };
      return judge(all, claim, { confirmations: 1, code: world.code, vaults: [world.chain.vault] });
    };
    beforeAll(async () => {
      honest();
      const made = await taken();
      p = made.p;
      await final();
      good = await row(made.api, p);
      await world.stop(made.api);
    }, 60_000);

    it("holds for the payment on record, and names it exactly", async () => {
      const { authorization } = p.payload.payload;
      const [used] = await world.chain.test.getContractEvents({ address: USDG, abi: [{ type: "event", name: "AuthorizationUsed", inputs: [{ name: "authorizer", type: "address", indexed: true }, { name: "nonce", type: "bytes32", indexed: true }] }], args: { nonce: authorization.nonce }, fromBlock: 0n } as never);
      const seen = await prove();
      expect(seen).toMatchObject({ is: "paid", final: true, late: false, place: { transactionHash: used!.transactionHash, blockNumber: used!.blockNumber!.toString(), blockHash: used!.blockHash } });
      const receipt = await world.chain.test.getTransactionReceipt({ hash: used!.transactionHash! });
      const log = receipt.logs.find((l) => l.logIndex === (seen as Extract<Verdict, { is: "paid" }>).place.logIndex)!;
      expect([log.address.toLowerCase(), BigInt(log.data)]).toEqual([USDG.toLowerCase(), 2000n]);
    });

    const stranger = accounts.stranger.address;
    it.each<[string, () => Partial<PaymentRow>]>([
      ["another payer", () => ({ payer: stranger })],
      ["another recipient", () => ({ payTo: stranger })],
      ["another asset", () => ({ asset: world.chain.stakeToken })],
      ["a smaller amount", () => ({ amountUnits: "1999" })],
      ["a larger amount", () => ({ amountUnits: "2001" })],
      ["another nonce", () => ({ authorizationNonce: `0x${"9".repeat(64)}` })],
      ["another nonce, and the key that goes with it", () => ({ authorizationNonce: `0x${"9".repeat(64)}`, authorizationKey: good.authorizationKey.replace(/0x[0-9a-f]{64}$/, `0x${"9".repeat(64)}`) })],
      ["another network", () => ({ network: "eip155:1" })],
    ])("does not hold for %s", async (_, change) => {
      expect((await prove(change())).is).not.toBe("paid");
    });
    it("a false expiry changes nothing about what was paid, and is noticed", async () => {
      expect(await prove({ validBefore: good.validBefore - 5_000 })).toMatchObject({ is: "paid", late: true });
    });

    type Lie = (call: RpcCall, result: any) => unknown;
    const only = (method: string, edit: (result: any, call: RpcCall) => unknown): Lie => (call, result) => (call.method === method && result ? edit(structuredClone(result), call) : result);
    const logs = (edit: (logs: any[]) => any[]): Lie => only("eth_getTransactionReceipt", (r) => ({ ...r, logs: edit(r.logs) }));
    const other32 = `0x${"7".repeat(64)}`;
    const liesOf: [string, Lie][] = [
      ["another chain", only("eth_chainId", () => "0x1")],
      ["a failed transaction", only("eth_getTransactionReceipt", (r) => ({ ...r, status: "0x0" }))],
      ["another block hash in the receipt", only("eth_getTransactionReceipt", (r) => ({ ...r, blockHash: other32 }))],
      ["other blocks", only("eth_getBlockByNumber", (r) => ({ ...r, hash: other32 }))],
      ["no such event", only("eth_getLogs", () => [])],
      ["another transaction", only("eth_getLogs", (r) => r.map((l: any) => ({ ...l, transactionHash: other32 })))],
      ["an unspent authorization", only("eth_call", () => `0x${"0".repeat(64)}`)],
      ["another recipient", logs((all) => all.map((l) => (l.topics.length === 3 && l.data !== "0x" ? { ...l, topics: [l.topics[0], l.topics[1], `0x${"0".repeat(24)}${stranger.slice(2).toLowerCase()}`] } : l)))],
      ["another amount", logs((all) => all.map((l) => (l.data !== "0x" ? { ...l, data: `0x${"1".padStart(64, "0")}` } : l)))],
      ["the same authorization twice", logs((all) => [...all, ...all.map((l) => ({ ...l, logIndex: `0x${(Number(l.logIndex) + 50).toString(16)}` }))])],
      ["another place in the block", logs((all) => all.map((l) => ({ ...l, logIndex: `0x${(Number(l.logIndex) + 5).toString(16)}` })))],
      ["another token", logs((all) => all.map((l) => ({ ...l, address: stranger })))],
      ["no answer", () => { throw new Error("offline"); }],
      ["a cancellation", (call, result) => (call.method === "eth_getLogs" && JSON.stringify(call.params).includes("0x1cdd46ff") ? [{ address: USDG, topics: call.params[0].topics.flat(), data: "0x", blockNumber: "0x1", blockHash: other32, transactionHash: other32, transactionIndex: "0x0", logIndex: "0x0", removed: false }] : result)],
    ];
    it.each(liesOf)("one provider that reports %s is enough to stop it, whichever it is", async (_, lie) => {
      for (const liar of [first, second]) {
        honest();
        liar.alter = lie;
        const result = await prove();
        expect(result.is, JSON.stringify(result)).toBe("unclear");
      }
      // If both say so, that is no evidence either.
      first.alter = second.alter = lie;
      expect((await prove()).is).not.toBe("paid");
    });

    it("waits while either provider has not finalized the block", async () => {
      for (const slow of [first, second]) {
        honest();
        const old = await world.chain.test.getBlock({ blockNumber: BigInt(good.claimedAtBlock) });
        slow.alter = (call, result) => (call.method === "eth_getBlockByNumber" && call.params[0] === "finalized" ? { ...(result as object), number: `0x${old.number.toString(16)}`, hash: old.hash, timestamp: `0x${old.timestamp.toString(16)}` } : result);
        expect(await prove()).toMatchObject({ is: "paid", final: false });
      }
    });

    it("takes two providers", async () => {
      await expect(prove({}, chains().slice(0, 1))).rejects.toThrow(/two/);
    });

    it("without it the running API records nothing, says nothing wrong, and tells the operator", async () => {
      for (const [who, alter] of [[second, liesOf[1]![1]], [second, liesOf.find(([n]) => n === "no answer")![1]], [first, liesOf.find(([n]) => n === "another place in the block")![1]]] as const) {
        const lines: string[] = [];
        api = await world.start();
        for (const level of ["warn", "error"] as const) vi.spyOn(api.service.payments.log, level).mockImplementation((...args: any[]) => void lines.push(args.map((a) => (typeof a === "string" ? a : JSON.stringify(a))).join(" ")));
        who.alter = alter;
        const answer = await world.ask(api, p);
        expect([answer.status, answer.body.error.code]).toEqual([409, "PAYMENT_HELD"]);
        await api.service.maintain();
        expect(lines.join("\n")).toMatch(/not registered/);
        honest();
        expect(await lateEntries(p)).toEqual([]);
        await world.stop(api);
        vi.restoreAllMocks();
      }
    }, 60_000);

    it("without a checker there is none, and it is found once there is one again", async () => {
      api = await world.start();
      await world.stopChecker();
      expect((await ask(api, p)).body.error.code).toBe("PAYMENT_HELD");
      expect(await lateEntries(p)).toEqual([]);
      await world.restartChecker({ chains: chains() });
      await until(async () => (await ask(api, p), await lateEntries(p)).length, (n) => n === 1);
    }, 60_000);
  });

  it("the witness itself refuses conflicts, whatever the API asks", async () => {
    const { p, transactionHash, api } = await taken();
    const { decider } = api.service.payments;
    const [q, unpaid] = [await world.pay(api), await world.pay(api)];
    const registration = async (payment: Payment, change = {}) => {
      const { from, to, value, validBefore } = payment.payload.payload.authorization;
      return { key: payment.key, validBefore: Number(validBefore), payer: from, asset: USDG, payTo: to, amountUnits: String(value), ...change };
    };
    const block = `0x${"a".repeat(64)}`;
    // As if the checker were taken over too: its login and its key, and the functions that it may call.
    await world.stopChecker();
    const checker = standIn((text, values, login) => world.witness.sql(text, values, login));
    type Late = [string, number, number, string];
    const evidence: Late = [transactionHash, 1, 7, block];
    const late = ({ key: k, validBefore, payer, asset, payTo, amountUnits }: Awaited<ReturnType<typeof registration>>, proof: Late) => checker.late(k, validBefore, [payer, asset, payTo, amountUnits].join().toLowerCase(), proof);
    const known = await registration(p);
    const before = await world.sql("SELECT seq FROM canon_witness.state");
    for (const bad of [["0x1", 1, 7, block], [transactionHash, 1, 7, ""], [transactionHash, -1, 7, block], [transactionHash, 1, -4, block]] as Late[]) await expect(late(known, bad)).rejects.toThrow();
    expect(await world.sql("SELECT seq FROM canon_witness.state")).toEqual(before);
    await late(known, evidence);
    expect(await record(p)).toMatchObject({ held: "unregistered", decision: null });
    const after = await world.sql("SELECT * FROM canon_witness.history ORDER BY seq");
    // The same again is the same record.
    await late(known, evidence);
    expect(await record(p)).toMatchObject({ held: "unregistered", decision: null });
    for (const [reg, proof] of [
      [known, [transactionHash, 2, 7, block]], [known, [`0x${"b".repeat(64)}`, 1, 7, block]], [known, [transactionHash, 1, 7, `0x${"b".repeat(64)}`]], [known, [transactionHash, 1, 8, block]],
      [{ ...known, amountUnits: "1" }, evidence], [{ ...known, payTo: accounts.stranger.address }, evidence], [{ ...known, validBefore: known.validBefore + 1 }, evidence],
      // One transfer cannot pay for two.
      [await registration(q), evidence],
    ] as [typeof known, Late][]) await expect(late(reg, proof), JSON.stringify([reg, proof])).rejects.toMatchObject({ code: expect.stringMatching(/^(CW012|23505)$/) });
    // Held means held: not even void, because this one was paid.
    for (const decision of ["response", "refund", "void"] as const) expect(await decider.decide(known, decision, decision === "response" ? "c".repeat(64) : null)).toMatchObject({ decision: null, held: "unregistered" });
    expect(await world.sql("SELECT * FROM canon_witness.history ORDER BY seq")).toEqual(after);
    // An ordinary registration has to agree with the record too.
    const plain = await registration(unpaid);
    expect(await decider.register(plain, true)).toMatchObject({ held: null });
    for (const change of [{ amountUnits: "1" }, { payTo: accounts.stranger.address }, { validBefore: plain.validBefore - 1 }]) await expect(decider.register({ ...plain, ...change }, true)).rejects.toMatchObject({ code: "PAYMENT_HELD" });
    expect(await decider.register(plain, false)).toMatchObject({ held: null });
    // One that is registered already needs no evidence, and is not held for it.
    await late(plain, [`0x${"c".repeat(64)}`, 1, 7, block]).catch((error) => expect(error).toMatchObject({ code: "CW012" }));
    expect(await record(unpaid)).toMatchObject({ late_transaction: null });
    for (const login of ["alice", "bob", "api"]) await expect(world.sql("SELECT * FROM canon_witness.record_late(7,1,'c','k',1,'t','0x',1,1,'0x',1,'0x')", [], login), login).rejects.toThrow(/permission denied/);
    await expect(world.sql("SELECT * FROM canon_witness.register_late('a','b',1,'c',now(),'k',1,'t','0x','1','1','0x')", [], "api")).rejects.toThrow(/does not exist/);
    await expect(world.sql("UPDATE canon_witness.payments SET held = NULL", [], "api")).rejects.toThrow(/permission denied/);
    await world.restartChecker({ chains: chains() });
    expect(world.status(api)).toBe("active");
  }, 60_000);

  it("the time to collect stands still while a payment is held, but not if two operators gave it up", async () => {
    let api = await world.start();
    const make = async () => {
      const p = await world.pay(api);
      vi.spyOn(api.store, "saveCandidate").mockRejectedValueOnce(new Error("died"));
      expect((await world.ask(api, p)).status).toBe(502);
      return p;
    };
    const [kept, closed] = [await make(), await make()];
    await final();
    await api.service.maintain();
    await world.stop(api);
    api = await world.start(); // Holds both.
    await api.service.maintain();
    const id = (await row(api, kept)).id;
    expect((await row(api, kept)).heldSince).not.toBeNull();
    await api.store.giveUp((await row(api, closed)).id, "test");
    // Held for 40 days, with 3 left when it began.
    await world.primary.sql("UPDATE payments SET held_since = $1, retain_until = $2 WHERE id = $3", [Date.now() - 40 * DAY, Date.now() - 37 * DAY, id]);
    await api.service.maintain();
    expect([(await row(api, kept)).status, (await row(api, closed)).status]).toEqual(["settled", "settled"]);
    await world.confirm();
    await world.confirm("close", closed.key);
    await until(async () => (await api.service.maintain(), (await row(api, closed)).status), (status) => status === "refund_due");
    const after = await row(api, kept);
    expect([after.status, after.heldSince, (await row(api, closed)).status]).toEqual(["settled", null, "refund_due"]);
    expect(after.retainUntil! - Date.now()).toBeGreaterThan(2.99 * DAY);
    expect(after.retainUntil! - Date.now()).toBeLessThan(3.01 * DAY);
    expect((await ask(api, kept)).status).toBe(200);
  }, 60_000);

  it("a payment that waited long before it was registered still gets its full time", async () => {
    const { p, api } = await taken();
    await final();
    // An earlier release settled it, and could then only leave it there.
    const [used] = [await row(api, p)];
    const found = await judge(chains(), claimOf(used.authorizationKey, [used.payer, used.asset, used.payTo, used.amountUnits].join().toLowerCase(), used.validBefore)!, { code: world.code });
    if (found.is !== "paid") throw new Error(JSON.stringify(found));
    await api.store.markSettled(used.id, { transactionHash: found.place.transactionHash, transferLogIndex: found.place.logIndex, blockNumber: found.place.blockNumber });
    await world.primary.sql("UPDATE payments SET retain_until = $1, finalized_at = $1 WHERE id = $2", [Date.now() - 60 * DAY, used.id]);
    await api.service.maintain();
    expect(await record(p)).toMatchObject({ held: "unregistered" });
    await release(p);
    await api.service.maintain();
    await api.service.maintain();
    expect((await row(api, p)).status).toBe("settled");
    expect((await row(api, p)).retainUntil! - Date.now()).toBeGreaterThan(29 * DAY);
    expect((await ask(api, p)).status).toBe(200);
  }, 60_000);

  it("the witness goes back to before the record: an import puts it back, with its evidence and its hold", async () => {
    const { p, api } = await taken();
    await final();
    await world.witness.dump("late1.dump");
    await ask(api, p);
    const before = await record(p);
    expect(before).toMatchObject({ held: "unregistered" });
    await world.stop(api);
    await world.witness.restoreDump("late1.dump");
    await world.stop(await world.start(/halted: it has lost decisions/));
    await world.putBack();
    expect(await record(p)).toEqual(before);
    const next = await world.start();
    expect((await ask(next, p)).body.error.code).toBe("PAYMENT_HELD");
    expect(await lateEntries(p)).toHaveLength(1);
    await release(p);
    expect((await ask(next, p)).status).toBe(200);
  }, 60_000);

  it("the primary goes back to before the record: the witness still holds it", async () => {
    const { p, api } = await taken();
    await final();
    await world.primary.dump("late2.dump");
    await ask(api, p);
    await world.stop(api);
    await world.primary.restoreDump("late2.dump");
    const next = await world.start();
    expect((await ask(next, p)).body.error.code).toBe("PAYMENT_HELD");
    await next.service.maintain();
    expect(await lateEntries(p)).toHaveLength(1);
    expect(await record(p)).toMatchObject({ held: "unregistered" });
  }, 60_000);

  // M11, which stays open: nothing on either side can tell that this one was answered. What is left is the hold.
  it("both go back to before an answered payment was registered: it comes back held, and nothing decides it", async () => {
    let api = await world.start();
    const p = await world.pay(api);
    const register = api.service.payments.decider.register.bind(api.service.payments.decider);
    vi.spyOn(api.service.payments.decider, "register").mockImplementationOnce(async (...args) => {
      await Promise.all([world.primary.dump("late3-p.dump"), world.witness.dump("late3-w.dump")]);
      return register(...args);
    });
    expect((await ask(api, p)).status).toBe(200);
    await world.stop(api);
    await Promise.all([world.primary.restoreDump("late3-p.dump"), world.witness.restoreDump("late3-w.dump")]);
    await world.primary.sql("UPDATE payments SET lease_until = 0");
    api = await world.start();
    await final();
    expect((await ask(api, p)).body.error.code).toBe("PAYMENT_HELD");
    expect(await record(p)).toMatchObject({ held: "unregistered", decision: null });
    await world.confirm();
    for (let i = 0; i < 3; i++) await api.service.maintain();
    expect((await ask(api, p)).body.error.code).toBe("PAYMENT_HELD");
    expect(await record(p)).toMatchObject({ held: "unregistered", decision: null });
  }, 60_000);

  it("a payment that is not on record here is never registered, however good its evidence", async () => {
    const { p, api } = await taken();
    await final();
    await world.primary.sql("DELETE FROM payments WHERE authorization_key = $1", [p.key]);
    const answer = await world.ask(api, p);
    expect([answer.status, answer.body.error.code]).toEqual([409, "PAYMENT_HELD"]);
    await api.service.maintain();
    expect([await record(p), await lateEntries(p)]).toEqual([undefined, []]);
  }, 60_000);

  it("the commands show the hold and its evidence, and promise nothing while it lasts", async () => {
    const { p, transactionHash, api } = await taken();
    await final();
    await ask(api, p);
    for (let i = 0; i < 2; i++) await api.service.maintain();
    const env = { NODE_ENV: "test", ORACLE_PRIVATE_KEY: key(2), RPC_URL: world.chain.rpcUrl, DATABASE_URL: world.primary.url() };
    const own = { ...env, WITNESS_OPERATOR_URL: world.witness.url("alice") };
    const held = JSON.parse((await spawnCli("witness", ["held"], own)).output) as any[];
    expect(held.find(({ key: k }) => k === p.key)).toMatchObject({ held: "unregistered", late_transaction: transactionHash });
    const { id } = await row(api, p);
    expect((await spawnCli("refunds", ["list"], own)).output).toMatch(/"held": "unregistered"/);
    expect((await spawnCli("refunds", ["list"], env)).output).toMatch(/WITNESS_OPERATOR_URL/);
    const closed = await spawnCli("refunds", ["close", id], own);
    expect(closed).toMatchObject({ code: 1, output: expect.stringMatching(/holds payment.*unregistered.*witness release/s) });
    expect(closed.output).not.toMatch(/within a minute/);
    await sleep(1);
  }, 60_000);
});

describe.skipIf(!HAS_CLUSTERS)("M-2b: late records in the witness", () => {
  let server: Server;
  const sql = (...args: Parameters<ReturnType<typeof sqlOn>>) => sqlOn(server, "postgres")(...args);
  const as = async <T>(work: (client: pg.Client) => Promise<T>) => {
    const client = new pg.Client({ connectionString: server.url() });
    await client.connect();
    try {
      return await work(client);
    } finally {
      await client.end();
    }
  };
  const file = (path: string) => readFileSync(new URL(`../../witness/${path}`, import.meta.url), "utf8");
  const [tx, block] = [`0x${"a".repeat(64)}`, `0x${"b".repeat(64)}`];
  const late = (api: ReturnType<typeof rawApi>, key: string, index = 1) => api.change("register_late", key, now() - 5000, "0xpayer,0xusdg,0xvault,5", tx, index, 77, block);
  afterEach(() => server?.destroy());

  /** Version 2 as step 4 released it, with everything that it can record. */
  const version2 = async () => {
    server = await Server.create();
    await installV1(sql as never);
    await populate(sql as never);
    await sql(file("upgrades/0002_version.sql"));
    await sql("UPDATE canon_witness.state SET holder = NULL, epoch = NULL, lease_until = '-infinity'");
    const { digest } = await as((client) => examine(client));
    await sql("SELECT canon_witness._append('upgrade', '', $1, 'postgres')", [`1 2 ${digest}`]);
    await confirm(sql as never);
    const api = rawApi(sql as never);
    await api.open(2);
    for (const key of ["v2 answered", "v2 open"]) await api.register(key);
    await api.decide("v2 answered", "response", "hash-v2");
    await api.leave();
    expect(await as((client) => examine(client))).toMatchObject({ version: 2, problems: [], schema: "as released" });
  };

  /** Version 3 as step 5 released it. */
  const version3 = async () => {
    await version2();
    await sql(file("upgrades/0003_late_registration.sql"));
    await sql("UPDATE canon_witness.state SET holder = NULL, epoch = NULL, lease_until = '-infinity'");
    const { digest } = await as((client) => examine(client));
    await sql("SELECT canon_witness._append('upgrade', '', $1, 'postgres')", [`2 3 ${digest}`]);
    await confirm(sql as never);
  };

  it("an upgrade from version 2 keeps every record, and can be undone until something is written", async () => {
    await version2();
    const before = await everything(sql as never);
    const { digest } = await as((client) => examine(client));
    expect(await as((client) => migrate(client, "upgrade", {}))).toMatchObject({ from: 2, to: WITNESS_VERSION, digest });
    const last = before.history.at(-1)!.seq;
    expect(await everything(sql as never, last)).toEqual(before);
    expect(await as((client) => migrate(client, "downgrade", {}))).toMatchObject({ from: WITNESS_VERSION, to: 2 });
    expect(await everything(sql as never, last)).toEqual(before);
    expect(await as((client) => examine(client, { until: Number(last) }))).toMatchObject({ version: 2, digest, problems: [], schema: "as released" });
    await as((client) => migrate(client, "upgrade", {}));
    await start(sql as never);
    await agree(sql as never, "confirm");
    await expect(rawApi(sql as never).open(2)).rejects.toMatchObject({ code: "CW011" });
    const api = rawApi(sql as never);
    await api.open(WITNESS_VERSION);
    await api.checker.late("late", now() - 5000, [PARTIES.payer, PARTIES.asset, PARTIES.payTo, "5"].join(), [tx, 1, 77, block]);
    await api.leave();
    await expect(as((client) => migrate(client, "downgrade", {}))).rejects.toThrow(/only go forward/);
    // Not even by hand.
    await expect(sql(file("downgrades/0003_late_registration.sql"))).rejects.toThrow(/cannot keep their evidence/);
    expect(await as((client) => examine(client))).toMatchObject({ version: WITNESS_VERSION, problems: [] });
  }, 60_000);

  it("late records add up with the history through every hold, release and recovery, and a change to one is found", async () => {
    await version3();
    const api = rawApi(sql as never);
    await api.open(3);
    for (const [i, key] of ["held", "answered", "refunded", "let go"].entries()) await late(api, key, i);
    await confirm(sql as never);
    for (const key of ["answered", "refunded", "let go"]) await approve(sql as never, await request(sql as never, "release", key));
    await api.decide("answered", "response", "hash-l");
    await api.decide("refunded", "refund");
    // It was made, so it cannot be void, released or not.
    for (const key of ["held", "let go"]) expect(await api.decide(key, "void")).toMatchObject({ decision: null });
    await api.open(3); // Holds the released one like any other, and leaves the reason of the held one.
    const held = async () => Object.fromEntries((await sql("SELECT key, held FROM canon_witness.payments WHERE key IN ('held', 'let go')")).map((r) => [r.key, r.held]));
    expect(await held()).toEqual({ held: "unregistered", "let go": "cold start" });
    const known = (kind: string, key: string, data: string) => ({ kind, key, data });
    const proof = (index: number, hash = block) => `1700000000 epoch-0 0xpayer,0xusdg,0xvault,5 ${tx} ${index} 77 ${hash}`;
    const [{ data: ours }] = (await sql("SELECT data FROM canon_witness.history WHERE kind = 'late' AND key = 'held'")) as [{ data: string }];
    const quarantine = (list: unknown[], ...version: number[]) => sql(`SELECT * FROM canon_witness.quarantine($1${version.length ? ", $2" : ""})`, [JSON.stringify(list), ...version], "alice");
    // Older software would leave out what it does not know.
    await expect(quarantine([])).rejects.toThrow(/does not exist/);
    await expect(quarantine([], 2)).rejects.toMatchObject({ code: "CW011" });
    const before = await everything(sql as never);
    await expect(quarantine([known("late", "held", ours.replace(block, tx))], 3)).rejects.toMatchObject({ code: "CW012" });
    await expect(quarantine([known("late", "put back", proof(0))], 3)).rejects.toThrow(/payments_late_transfer/);
    expect(await everything(sql as never)).toEqual(before);
    const [done] = await quarantine([known("late", "held", ours), known("late", "put back", proof(9)), known("late", "put back and refunded", proof(10)), known("decide", "put back and refunded", "refund ")], 3);
    expect(done).toMatchObject({ imported: "3" });
    expect(await held()).toEqual({ held: "unregistered", "let go": "quarantine" });
    expect((await sql("SELECT held, late_log_index FROM canon_witness.payments WHERE key = 'put back'"))[0]).toEqual({ held: "unregistered", late_log_index: 9 });
    const clean = await as((client) => examine(client));
    expect(clean).toMatchObject({ version: 3, schema: "as released", problems: [] });
    for (const [change, back] of [["late_block_hash = '0x1'", `late_block_hash = '${block}'`], ["late_log_index = 50", "late_log_index = 0"], ["held = NULL", "held = 'unregistered'"], ["terms = 'x'", "terms = '0xpayer,0xusdg,0xvault,5'"]]) {
      await sql(`UPDATE canon_witness.payments SET ${change} WHERE key = 'held'`);
      expect((await as((client) => examine(client))).problems).toEqual([expect.stringMatching(/payment held: /)]);
      await sql(`UPDATE canon_witness.payments SET ${back} WHERE key = 'held'`);
    }
    expect((await as((client) => examine(client))).digest).toBe(clean.digest);
    // And the next version takes all of it as it is.
    await sql("UPDATE canon_witness.state SET lease_until = '-infinity'");
    expect(await as((client) => migrate(client, "upgrade", {}))).toMatchObject({ from: 3, to: WITNESS_VERSION, digest: clean.digest });
    expect(await as((client) => examine(client))).toMatchObject({ version: WITNESS_VERSION, schema: "as released", problems: [] });
  }, 60_000);
});
