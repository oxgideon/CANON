// Version 7: nobody decides alone. What a stolen API or a stolen checker can still do, what an honest checker makes of false
// claims, and how each thing that can be stuck comes to an end.
import { createHash, randomUUID } from "node:crypto";
import { type OperatorList, TRANSFER_WITH_AUTHORIZATION, createChain, judge, randomNonce, signAttestation } from "@canon/core";
import pg from "pg";
import { type Hex, parseSignature } from "viem";
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { loadConfig } from "../../src/config.js";
import { examine, migrate } from "../../src/witness-schema.js";
import { type Registration, WITNESS_VERSION, entryTypedData, localSigner, nextHead, openSession } from "../../src/witness.js";
import { type Payment, submitDirectly } from "../attacks/client.js";
import { type RpcCall, rpcProxy } from "../attacks/rpc-proxy.js";
import { type Api, USDG, accounts, key } from "../harness.js";
import { spawnCli } from "./cli.js";
import { HAS_CLUSTERS, Server } from "./cluster.js";
import { agree, approve, change, checkerKey, firstList, historyKey, keys, operatorEnv, pinOf, request, start } from "./operators.js";
import { PARTIES, h, standIn, tx } from "./stand-in.js";
import { installV1, now, rawApi, sqlOn } from "./v1.js";
import { type World, createWorld, until } from "./world.js";

const small = (address: string) => address.toLowerCase() as Hex;
/** Everything that decides, releases or approves, and who may never call it. */
const CALLS = {
  api: ["open('a','b',7,1,'c',0,1,'x')", "register('a','b',1,'c',now(),'k',1,'t',true,1,'x')", "propose('a','b',1,'c',now(),'k','refund ',1,'x')"],
  checker: ["heartbeat(7)", "adopt(7,1,'c',1,'x')", "record_late(7,1,'c','k',1,'t','0x',1,1,'0x',1,'0x')", "state_fact(7,1,'c','k','paid_final','x',1,'x')", "confirm(7,1,'c','k',1,1,'x')", "work(0,1)"],
  operator: ["request(7,'{}','x')", "approve(1,'x','x')", "freeze(7,'x')", "establish(7,'{}','{}','x')"],
};
const INSIDE = ["_append('decide','k','refund ','api')", "_checked('decide','k','refund ',1,'x')", "_intend('k','operators','refund ')", "_import('','x')"];

describe.skipIf(!HAS_CLUSTERS)("the payment checker", () => {
  let world: World;
  let api: Api;
  /** What came into the vault past the API. */
  let direct = 0n;
  let first: Awaited<ReturnType<typeof rpcProxy>>;
  let second: Awaited<ReturnType<typeof rpcProxy>>;
  const chains = () => [first, second].map(({ url }) => createChain({ ...loadConfig({}).chain, rpcUrl: url }));
  const own = () => world.checker!.checker;
  beforeAll(async () => {
    world = await createWorld();
    [first, second] = [await rpcProxy(world.chain.rpcUrl), await rpcProxy(world.chain.rpcUrl)];
    await world.restartChecker({ chains: chains() });
    api = await world.start();
  }, 90_000);
  afterEach(async () => {
    vi.restoreAllMocks();
    first.alter = second.alter = null;
  });
  afterAll(async () => {
    await world?.close();
    first?.close();
    second?.close();
  }, 60_000);

  const final = () => world.chain.test.mine({ blocks: 3 });
  const record = async (k: string) => (await world.sql<Record<string, any>>("SELECT decision, held, closed FROM canon_witness.payments WHERE key = $1", [k]))[0];
  const facts = async (k: string) => Object.fromEntries((await world.sql<{ kind: string; data: string }>("SELECT kind, data FROM canon_witness.facts WHERE key = $1", [k])).map(({ kind, data }) => [kind, data]));
  const count = async (kind: string, k: string) => Number((await world.sql<{ n: string }>("SELECT count(*) AS n FROM canon_witness.history WHERE kind = $1 AND key = $2", [kind, k]))[0]!.n);
  const row = async (p: Payment) => (await api.store.findPayment({ authorizationKey: p.key }))!;

  /** What a payer signs, and what the API says that it was. */
  const authorize = async (signed: { to?: Hex; value?: bigint; validFor?: number } = {}, claimed: Partial<Registration> = {}) => {
    const { timestamp } = await world.chain.test.getBlock();
    const message = { from: accounts.payer.address, to: signed.to ?? world.chain.vault, value: signed.value ?? 2000n, validAfter: 0n, validBefore: BigInt(Math.max(now(), Number(timestamp)) + (signed.validFor ?? 600)), nonce: randomNonce() as Hex };
    const signature = await accounts.payer.signTypedData({ domain: { name: "Global Dollar", version: "1", chainId: 4663, verifyingContract: USDG }, types: TRANSFER_WITH_AUTHORIZATION, primaryType: "TransferWithAuthorization", message });
    const known: Registration = { key: `eip155:4663:${USDG}:${message.from}:${message.nonce}`.toLowerCase(), validBefore: Number(message.validBefore), payer: message.from, asset: USDG, payTo: message.to, amountUnits: String(message.value), ...claimed };
    return {
      known, key: known.key, message,
      send: async () => {
        if (message.to === world.chain.vault) direct += message.value;
        return world.chain.send("MockUSDG", "MockUSDG", USDG, "transferWithAuthorization", [message.from, message.to, message.value, 0n, message.validBefore, message.nonce, signature]);
      },
      cancel: async () => {
        const cancelled = await accounts.payer.signTypedData({ domain: { name: "Global Dollar", version: "1", chainId: 4663, verifyingContract: USDG }, types: { CancelAuthorization: [{ name: "authorizer", type: "address" }, { name: "nonce", type: "bytes32" }] }, primaryType: "CancelAuthorization", message: { authorizer: message.from, nonce: message.nonce } });
        const { r, s, yParity } = parseSignature(cancelled);
        await world.chain.send("MockUSDG", "MockUSDG", USDG, "cancelAuthorization", [message.from, message.nonce, 27 + yParity, r, s]);
      },
    };
  };
  type Made = Awaited<ReturnType<typeof authorize>>;
  /** The API proposes, whether or not it is true, and the checker looks once more if it had to wait. */
  const decide = async ({ known }: Made, decision: "void" | "refund" | "response") => {
    await api.service.payments.decider.decide(known, decision, decision === "response" ? h("text") : null).catch(() => null);
    return record(known.key);
  };
  const inTheFuture = async (seconds: number, work: () => Promise<void>) => {
    const id = await world.chain.test.snapshot();
    try {
      await world.chain.test.increaseTime({ seconds });
      await final();
      await work();
    } finally {
      await world.chain.test.revert({ id });
    }
  };

  // ------------------------------------------------------------------------------------------- what the chain shows

  type Row = [string, () => Promise<Made>, { future?: number; void: boolean; fact: RegExp | null; why?: RegExp }];
  const block = `\\d+ 0x[0-9a-f]{64}`;
  const other = accounts.stranger.address;
  it.each<Row>([
    ["was not used and has not expired", () => authorize(), { void: false, fact: null, why: /no finalized block is past its expiry/ }],
    ["expired unused", () => authorize(), { future: 2_000, void: true, fact: new RegExp(`^never_paid_final expired - ${block}$`) }],
    ["was registered with an earlier expiry than was signed", async () => {
      const made = await authorize({ validFor: 890 });
      return { ...made, known: { ...made.known, validBefore: now() + 5 } };
    }, { future: 300, void: false, fact: null, why: /later expiry than was registered/ }],
    ["was cancelled", async () => {
      const made = await authorize();
      await made.cancel();
      await final();
      return made;
    }, { void: true, fact: new RegExp(`^never_paid_final cancelled 0x[0-9a-f]{64} ${block}$`) }],
    ["was cancelled a moment ago", async () => {
      const made = await authorize();
      await made.cancel();
      return made;
    }, { void: false, fact: null, why: /not final/ }],
    ["went to somebody else, as was registered", async () => {
      const made = await authorize({ to: other });
      await made.send();
      await final();
      return made;
    }, { void: true, fact: new RegExp(`^never_paid_final elsewhere 0x[0-9a-f]{64} ${block}$`) }],
    ["went to somebody else, although the vault was registered", async () => {
      const made = await authorize({ to: other }, { payTo: world.chain.vault });
      await made.send();
      await final();
      return made;
    }, { void: true, fact: new RegExp(`^never_paid_final elsewhere 0x[0-9a-f]{64} ${block}$`) }],
    ["was made", async () => {
      const made = await authorize();
      await made.send();
      await final();
      return made;
    }, { void: false, fact: new RegExp(`^paid_final 0x[0-9a-f]{40} 2000 0x[0-9a-f]{64} \\d+ ${block}$`), why: /this payment was made/ }],
    ["was made a moment ago", async () => {
      const made = await authorize();
      await made.send();
      return made;
    }, { void: false, fact: /^paid_seen /, why: /not final yet/ }],
    ["was made after the expiry that was registered for it", async () => {
      const made = await authorize({}, { validBefore: now() - 100 });
      await made.send();
      await final();
      return made;
    }, { void: false, fact: /^paid_final /, why: /was made/ }],
    ["came in with another amount", async () => {
      const made = await authorize({ value: 7n }, { amountUnits: "2000" });
      await made.send();
      await final();
      return made;
    }, { void: false, fact: /^paid_final 0x[0-9a-f]{40} 7 /, why: /was made/ }],
    ["came in, although somebody else's address was registered", async () => {
      const made = await authorize({}, { payTo: other });
      await made.send();
      await final();
      return made;
    }, { void: false, fact: /^paid_final 0x[0-9a-f]{40} 2000 /, why: /was made/ }],
  ])("a payment that %s: whether it can be void is what the chain shows", async (_, make, expected) => {
    const made = await make();
    expect(await api.service.payments.decider.register(made.known, true)).toMatchObject({ decision: null, held: null });
    const look = async () => {
      expect(await decide(made, "void")).toMatchObject({ decision: expected.void ? "void" : null });
      const [found] = Object.entries(await facts(made.key)).map(([kind, data]) => `${kind} ${data}`);
      if (expected.fact) expect(found).toMatch(expected.fact);
      else expect(found).toBeUndefined();
      if (expected.why) expect(await own().confirm(made.key)).toMatchObject({ done: false, why: expect.stringMatching(expected.why) });
      // The recipient is always the one that has the money.
      if (found?.startsWith("paid")) expect(found.split(" ")[1]).toBe(small(world.chain.vault));
    };
    await (expected.future ? inTheFuture(expected.future, look) : look());
  }, 60_000);

  const code = (call: RpcCall, result: unknown) => (call.method === "eth_getCode" ? `${result}00` : result);
  it.each<[string, (call: RpcCall, result: any) => unknown, "one" | "both"]>([
    ["says that an authorization was used", (call, result) => (call.method === "eth_call" ? `0x${"1".padStart(64, "0")}` : result), "one"],
    ["has another finalized block", (call, result) => (call.method === "eth_getBlockByNumber" && result ? { ...result, hash: `0x${"7".repeat(64)}` } : result), "one"],
    ["says that it is later than it is", (call, result) => (call.method === "eth_getBlockByNumber" && result ? { ...result, timestamp: `0x${(Number(result.timestamp) + 9_000).toString(16)}` } : result), "one"],
    ["has a finalized block later than its last one", (call, result) => (call.method === "eth_blockNumber" ? `0x${(Number(result) - 4).toString(16)}` : result), "one"],
    ["serves another chain", (call, result) => (call.method === "eth_chainId" ? "0x1" : result), "one"],
    ["does not answer", () => { throw new Error("offline"); }, "one"],
    ["has other code for USDG", code, "one"],
    ["has other code for USDG, and the other one too", code, "both"],
  ])("nothing is void while a provider %s, and it is once they agree", async (_, lie, who) => {
    const made = await authorize();
    await api.service.payments.decider.register(made.known, true);
    await inTheFuture(2_000, async () => {
      for (const liars of who === "both" ? [[first, second]] : [[first], [second]]) {
        for (const liar of liars) liar.alter = lie;
        expect(await decide(made, "void")).toMatchObject({ decision: null });
        expect(await own().confirm(made.key)).toMatchObject({ done: false, waits: true });
        first.alter = second.alter = null;
      }
      // It finds that out by itself. Nobody has to ask again.
      await until(() => record(made.key), (r) => r?.decision === "void");
    });
  }, 60_000);

  // ------------------------------------------------------------------------------------- what is in a paid response

  it("confirms a response only if it is the one for paid calls, about this payment, at a price that operators approved", async () => {
    const free = key(77);
    const p = await world.pay(api);
    const { text } = await world.ask(api, p);
    const genuine = JSON.parse(text);
    await final();
    const made = await authorize();
    const { transactionHash } = await made.send();
    await final();
    await api.service.payments.decider.register(made.known, true);
    const { signature: _, ...attestation } = genuine.attestation;
    const about = { ...attestation, paymentAuthorizationNonce: made.message.nonce, paymentTransactionHash: transactionHash };
    const sign = async (change: object = {}, { endpoint = genuine.endpoint, account = accounts.oracle } = {}) => JSON.stringify({ ...genuine, endpoint, attestation: await signAttestation(endpoint, { ...about, ...change, signer: account.address }, account) });
    const { privateKeyToAccount } = await import("viem/accounts");
    const ask = async (body: string, claimed = body) => {
      await api.service.payments.decider.decide(made.known, "response", createHash("sha256").update(claimed).digest("hex"), body).catch(() => null);
      return { answer: await own().confirm(made.key, { text: body }), decision: (await record(made.key))!.decision };
    };
    const honest = await sign();
    const cases: [string, RegExp, string?][] = [
      [await sign({}, { account: privateKeyToAccount(free) as never }), /not valid/], // The key for free responses is another one.
      [text, /names another payment/], [await sign({ paymentAuthorizationNonce: null, paymentTransactionHash: null }), /names another payment|not valid/],
      [await sign({ paymentTransactionHash: `0x${"5".repeat(64)}` }), /another transaction/],
      [honest.replace(/"accountType":"\w+"/, '"accountType":"other"'), /not valid/], [honest, /another response was sent/, "something else"], ["{", /cannot be read/],
      [JSON.stringify({ ...genuine, endpoint: "/v1/quote", attestation: await signAttestation("/v1/quote", { ...about, signer: accounts.oracle.address }, accounts.oracle) }), /not valid/],
    ];
    for (const [body, why, claimed] of cases) expect(await ask(body, claimed), String(why)).toMatchObject({ answer: { done: false, why: expect.stringMatching(why) }, decision: null });
    expect(await own().confirm(made.key)).toMatchObject({ done: false, why: expect.stringMatching(/has not sent the text/) });
    expect(await ask(honest)).toMatchObject({ decision: "response" });
  }, 60_000);

  it("a payment of less than the price buys nothing, whatever the API registered as its amount", async () => {
    const p = await world.pay(api);
    const genuine = JSON.parse((await world.ask(api, p)).text);
    const { signature: _, ...attestation } = genuine.attestation;
    // The last one is a price for some, and still not what was agreed here.
    for (const [value, claimed, why] of [[1n, "1", /not a price/], [1n, "2000", /something else is on record/], [1999n, "1999", /not a price/], [1400n, "2000", /something else is on record/]] as const) {
      const made = await authorize({ value }, { amountUnits: claimed });
      const { transactionHash } = await made.send();
      await final();
      await api.service.payments.decider.register(made.known, true);
      const body = JSON.stringify({ ...genuine, attestation: await signAttestation(genuine.endpoint, { ...attestation, paymentAuthorizationNonce: made.message.nonce, paymentTransactionHash: transactionHash }, accounts.oracle) });
      await expect(api.service.payments.decider.decide(made.known, "response", createHash("sha256").update(body).digest("hex"), body)).rejects.toMatchObject({ code: "PAYMENT_HELD" });
      expect(await own().confirm(made.key, { text: body })).toMatchObject({ done: false, waits: false, why: expect.stringMatching(why) });
      expect(await record(made.key)).toMatchObject({ decision: null });
      // What did come in can go back.
      await agree(world.sql, "close", made.key);
      await until(() => record(made.key), (r) => r?.decision === "refund");
      expect((await facts(made.key)).paid_final).toContain(` ${value} `);
    }
  }, 60_000);

  it("confirms a correction only if the response key signed it, for this payment and the transaction that the chain has", async () => {
    const p = await world.pay(api);
    const { endpoint, attestation } = JSON.parse((await world.ask(api, p)).text);
    await final();
    const { signature: _, ...about } = attestation;
    const transaction = about.paymentTransactionHash as string;
    const signProposal = async (account = accounts.oracle, change: object = {}) => JSON.stringify(await signAttestation(endpoint, { ...about, signer: account.address, ...change }, account));
    const ask = async (body: string, named = transaction, claimed = body, where = endpoint) => {
      const hash = createHash("sha256").update(claimed).digest("hex");
      return api.service.payments.decider.correct(p.key, named, hash, { endpoint: where, attestation: body }).then(({ hash: is }) => (is === hash ? "confirmed" : "another one is on record"), (error: Error) => error.message);
    };
    const elsewhere = `0x${"5".repeat(64)}`;
    const honest = await signProposal();
    expect(await ask(await signProposal(accounts.stranger))).toMatch(/not a valid one for this payment/);
    expect(await ask(await signProposal(accounts.oracle, { paymentTransactionHash: elsewhere }))).toMatch(/not a valid one for this payment/);
    expect(await ask(await signProposal(accounts.oracle, { paymentAuthorizationNonce: elsewhere }))).toMatch(/not a valid one for this payment/);
    expect(await ask(honest, transaction, honest, "/v1/quote")).toMatch(/not a valid one for this payment/);
    expect(await ask(await signProposal(accounts.oracle, { paymentTransactionHash: elsewhere }), elsewhere)).toMatch(/another transaction than the chain has/);
    expect(await ask(honest, transaction, "something else")).toMatch(/another correction was sent/);
    expect(await count("correct", p.key)).toBe(0);
    expect(await ask(honest)).toBe("confirmed");
  }, 60_000);

  it("a payment that the witness does not know, and that went to somebody else, never gets on record", async () => {
    const made = await authorize({ to: other });
    await made.send();
    await final();
    const { key: k, validBefore, payer, asset, payTo, amountUnits } = made.known;
    expect(await own().late({ key: k, validBefore, terms: [payer, asset, payTo, amountUnits].join().toLowerCase() })).toMatchObject({ done: false, waits: false, why: expect.stringMatching(/not a vault/) });
    expect(await record(k)).toBeUndefined();
  }, 30_000);

  // ----------------------------------------------------------------------------------------- what can be stuck, and how it ends

  /** Charged, and CANON stopped before there was a response. */
  const charged = async () => {
    const p = await world.pay(api);
    vi.spyOn(api.store, "saveCandidate").mockRejectedValueOnce(new Error("died"));
    expect((await world.ask(api, p)).status).toBe(502);
    return p;
  };

  it("the checker is gone: nobody new is charged, and what was paid is answered once it is back", async () => {
    const [p, q] = [await charged(), await world.pay(api)];
    await world.stopChecker();
    // One that asks right after it stopped waits too.
    expect((await world.ask(api, p)).status).toBe(503);
    await world.sql("UPDATE canon_witness.state SET checker_seen = now() - interval '1 minute'");
    await until(() => api.service.payments.decider.ready().then(() => "ready", (e: Error) => e.message), (s) => /payment checker/.test(s));
    expect(await world.ask(api, q)).toMatchObject({ status: 503, body: { error: { message: expect.stringMatching(/payment checker/) } } });
    expect(await world.isSpent(q)).toBe(false);
    expect((await world.ask(api, p)).status).toBe(503);
    expect(await record(p.key)).toMatchObject({ decision: null });
    await world.restartChecker({ chains: chains() });
    await world.ready(api);
    for (const one of [p, q]) expect((await world.ask(api, one)).status).toBe(200);
    await world.judge(direct);
  }, 60_000);

  it("the API is gone or stolen: while everything is stopped, two operators and the checker still end a payment in a refund", async () => {
    const p = await charged();
    await final();
    await world.stop(api);
    await world.sql("SELECT canon_witness.freeze($1, 'stolen')", [WITNESS_VERSION], "alice");
    expect(await record(p.key)).toMatchObject({ held: "frozen" });
    // One operator, or the checker by itself, gets nowhere.
    const asked = await request(world.sql, "release", p.key);
    await expect(approve(world.sql, asked, "alice")).rejects.toMatchObject({ code: "CW009" });
    await approve(world.sql, asked);
    expect(await own().confirm(p.key)).toMatchObject({ done: false });
    await agree(world.sql, "close", p.key);
    await until(() => record(p.key), (r) => r?.decision === "refund");
    expect((await facts(p.key)).paid_final).toContain(" 2000 ");
    // Whether it is paid back is once more for two people to approve, and a wallet of its own to sign.
    await expect(agree(world.sql, "refund", p.key, { content: `0x${"1".repeat(64)}` })).resolves.toMatch(/refund approved/);
    await agree(world.sql, "resume");
    api = await world.start();
  }, 60_000);

  it("a held payment that was never made: two operators say so, the checker finds the same, and only then is it void", async () => {
    const [made, early] = [await authorize(), await authorize()];
    for (const { known } of [made, early]) await api.service.payments.decider.register(known, true);
    await world.stop(api);
    api = await world.start(); // Holds them.
    for (const { key: k } of [made, early]) expect(await record(k)).toMatchObject({ held: "cold start" });
    const run = (who: string, ...args: string[]) =>
      spawnCli("witness", args, { ORACLE_PRIVATE_KEY: key(2), RPC_URL: first.url, RPC_URL_SECOND: second.url, TEST_USDG_CODE: world.code, DATABASE_URL: ":memory:", WITNESS_OPERATOR_URL: world.witness.url(who), ...operatorEnv(who, world.list) });
    expect(await run("alice", "void", made.key)).toMatchObject({ code: 1, output: expect.stringMatching(/Nothing can be said about this payment yet/) });
    // Two who say it anyway do not make it so.
    await agree(world.sql, "void", early.key);
    expect(await own().confirm(early.key)).toMatchObject({ done: false, waits: true });
    expect(await record(early.key)).toMatchObject({ decision: null });
    await inTheFuture(2_000, async () => {
      const id = /approve (\d+)/.exec((await run("alice", "void", made.key)).output)?.[1] as string;
      expect(await run("bob", "approve", id)).toMatchObject({ code: 0 });
      for (const { key: k } of [made, early]) await until(() => record(k), (r) => r?.decision === "void");
    });
    // For one that was made, neither they nor the checker can.
    const paid = await charged();
    await final();
    expect(await run("alice", "void", paid.key)).toMatchObject({ code: 1, output: expect.stringMatching(/was made, in 0x/) });
    await agree(world.sql, "void", paid.key);
    expect(await own().confirm(paid.key)).toMatchObject({ done: false, why: expect.stringMatching(/was made/) });
    expect((await world.ask(api, paid)).status).toBe(200);
  }, 90_000);

  it("a response, a closing and a void that race end in one decision, and it is a true one", async () => {
    const seen: Record<string, number> = {};
    for (let i = 0; i < 12; i++) {
      const p = await charged();
      await final();
      const { payer, asset, payTo, amountUnits, validBefore } = await row(p);
      const known = { key: p.key, validBefore, payer, asset, payTo, amountUnits };
      await Promise.all([
        world.ask(api, p).catch(() => {}), new Promise((r) => setTimeout(r, i * 8)).then(() => agree(world.sql, "close", p.key)).catch(() => {}),
        api.service.payments.decider.decide(known, "void", null).catch(() => {}), own().work().catch(() => {}),
      ]);
      const end = await until(async () => (await world.ask(api, p), record(p.key)), (r) => !!r?.decision);
      expect(["response", "refund"]).toContain(end!.decision);
      expect(await count("decide", p.key)).toBe(1);
      seen[end!.decision] = (seen[end!.decision] ?? 0) + 1;
    }
    await world.judge(direct);
    expect(Object.values(seen).reduce((a, b) => a + b)).toBe(12);
  }, 100_000);

  // --------------------------------------------------------------------------------- a checker that is misled or old

  it("does not work with providers of one company, or that nobody has shown to be independent", async () => {
    const at = async (urls: [string, string]) => {
      const { Checker } = await import("../../../checker/src/checker.js");
      const checker = new Checker({ ...own().options, production: true, chains: urls.map((rpcUrl) => createChain({ ...loadConfig({}).chain, rpcUrl })) });
      await checker.beat();
      const { status } = checker;
      const answer = await checker.confirm("k");
      await checker.close();
      return [status, answer.done];
    };
    expect(await at(["https://one.test", "https://sub.one.test"])).toEqual([expect.stringMatching(/different companies/), false]);
    expect(await at(["https://one.test/a", "https://one.test/b"])).toEqual([expect.stringMatching(/different companies/), false]);
    expect(await at(["https://one.test", "https://three.test"])).toEqual([expect.stringMatching(/different companies/), false]);
    expect(await at(["https://one.test", "https://two.test"])).toEqual([expect.stringMatching(/how independent/), false]);
    const { Checker } = await import("../../../checker/src/checker.js");
    expect(() => new Checker({ ...own().options, chains: own().options.chains.slice(0, 1) })).toThrow(/two providers/);
    await expect(judge(own().options.chains.slice(0, 1), {} as never)).rejects.toThrow(/two/);
  }, 30_000);

  it("stops for good when the witness goes back under it, and confirms nothing from then on", async () => {
    const [p] = [await charged()];
    await final();
    await world.witness.dump("under.dump");
    const q = await world.pay(api);
    expect((await world.ask(api, q)).status).toBe(200);
    await own().beat();
    await world.stop(api);
    await world.witness.restoreDump("under.dump");
    await own().beat();
    expect(own().status).toMatch(/^stopped: .*no longer has the history/);
    expect(await own().confirm(p.key)).toMatchObject({ done: false, waits: true });
    await world.stop(await world.start(/halted: it has lost decisions/));
    await world.putBack();
    expect(await record(q.key)).toMatchObject({ decision: "response" });
    api = await world.start();
    await agree(world.sql, "release", p.key);
    // The API works on it by itself as well, and says so. A payer asks again then.
    const answer = await until(() => world.ask(api, p), ({ body }) => body.error?.code !== "PAYMENT_IN_PROGRESS");
    expect(answer, answer.text.slice(0, 300)).toMatchObject({ status: 200 });
    await world.judge(direct);
  }, 90_000);

  // Last, because the key changes.
  it("the checker's key is lost: two operators approve another, and what waited goes on", async () => {
    const p = await charged();
    await final();
    await world.stopChecker();
    const old = pinOf(world.list);
    const list = await change(world.sql, ({ terms }) => ({ terms: { ...terms, checker: small(keys.dave!.address) } }));
    // One with the old key notices, and so does the witness's reader if it writes all the same.
    await world.restartChecker({ chains: chains() }).catch(() => {});
    await own().beat();
    expect(own().status).toMatch(/key is not the one that the operators approved/);
    // It does not even look.
    expect(await own().confirm(p.key)).toEqual({ done: false, waits: true, why: own().status });
    expect(await own().late({ key: p.key, validBefore: now(), terms: "" })).toEqual({ done: false, waits: true, why: own().status });
    await world.restartChecker({ chains: chains(), signer: localSigner(keys.dave!), pin: pinOf(list) });
    await world.ready(api);
    expect((await world.ask(api, p)).status).toBe(200);
    expect(await openSession((text, values) => world.sql(text, values, "alice"), old).then(() => null, (e: Error) => e.message)).toBeNull();
    await world.judge(direct);
  }, 60_000);

  it("what is late, or sent by somebody else first, is one payment and one decision", async () => {
    const p = await world.pay(api);
    await submitDirectly(world.chain, p);
    await final();
    expect((await world.ask(api, p)).status).toBe(200);
    expect(await count("decide", p.key)).toBe(1);
  }, 30_000);
});

describe.skipIf(!HAS_CLUSTERS)("the rules of version 7 in the witness itself", () => {
  let server: Server;
  let name: string;
  let list: OperatorList;
  let n = 0;
  const sql = <T = any>(text: string, values?: unknown[], login?: string) => sqlOn(server, name)<T>(text, values, login);
  const as = async <T>(work: (client: pg.Client) => Promise<T>) => {
    const client = new pg.Client({ connectionString: server.url("postgres", server.port, name) });
    await client.connect();
    try {
      return await work(client);
    } finally {
      await client.end();
    }
  };
  beforeAll(async () => {
    server = await Server.create();
    await server.sql("CREATE DATABASE v1");
    name = "v1";
    await installV1(sql as never);
    await server.sql("CREATE DATABASE v7 TEMPLATE v1");
    name = "v7";
    await as((client) => migrate(client, "upgrade", {}));
  }, 60_000);
  beforeEach(async () => {
    name = `t${++n}`;
    await server.sql(`CREATE DATABASE ${name} TEMPLATE v7`);
    await sql("UPDATE canon_witness.state SET server = canon_witness._server()");
    list = await start(sql);
  });
  afterAll(() => server?.destroy(), 60_000);
  const decisions = async () => Number((await sql("SELECT count(*) AS n FROM canon_witness.payments WHERE decision IS NOT NULL"))[0].n);
  const believed = () => openSession((text, values) => sql(text, values, "alice"), pinOf(list)).then(() => null, (error: Error) => error.message);
  const problems = async () => (await as((client) => examine(client))).problems;
  const raw = async () => {
    const api = rawApi(sql as never);
    await api.open(WITNESS_VERSION);
    return api;
  };

  it("each login has its own functions, and nobody has a table", async () => {
    await sql("CREATE ROLE checker LOGIN IN ROLE canon_witness_checker").catch(() => {});
    const logins = { api: "api", checker: "checker", operator: "alice" };
    for (const [who, login] of Object.entries(logins)) {
      for (const [of, calls] of Object.entries(CALLS))
        if (of !== who) for (const call of calls) await expect(sql(`SELECT * FROM canon_witness.${call}`, [], login), `${login}: ${call}`).rejects.toThrow(/permission denied/);
      for (const call of INSIDE) await expect(sql(`SELECT canon_witness.${call}`, [], login), `${login}: ${call}`).rejects.toThrow(/permission denied/);
      for (const table of ["payments", "history", "intents", "facts", "signatures", "approvals", "state"])
        for (const text of [`SELECT * FROM canon_witness.${table}`, `DELETE FROM canon_witness.${table}`, `INSERT INTO canon_witness.${table} DEFAULT VALUES`]) await expect(sql(text, [], login), `${login}: ${text}`).rejects.toThrow(/permission denied/);
    }
  }, 60_000);

  it("a stolen API decides nothing, with its login and its key", async () => {
    const api = await raw();
    for (const k of ["a", "b"]) await api.register(k);
    await sql("UPDATE canon_witness.history SET at = at - interval '31 days'"); // So that no refund is refused for being early.
    for (const k of ["a", "b"]) for (const data of [`response ${h("x")}`, "refund ", "void ", `response ${h("y")}`]) await api.propose(k, data);
    await expect(api.propose("a", `correct ${tx("a")} ${h("x")}`)).rejects.toMatchObject({ code: "CW008" });
    for (const data of ["", "refund", "approved ", "response x", "response ", `response ${h("x")} `, "void x", `Response ${h("x")}`]) await expect(api.propose("a", data), data).rejects.toMatchObject({ code: "CW012" });
    expect(await decisions()).toBe(0);
    expect(await problems()).toEqual([]);
    await sql("UPDATE canon_witness.history SET at = at + interval '31 days' WHERE at < now() - interval '30 days'");
    // Nor with the owner's rights over the database: what it signs alone nobody believes.
    const [at] = await sql("SELECT deployment, seq::int AS seq, head FROM canon_witness.state");
    const entry = { seq: at.seq + 1, kind: "decide", key: "a", data: "refund " };
    const head = nextHead(at.head, entry);
    const signature = await historyKey.signTypedData(entryTypedData({ deployment: at.deployment, chainId: 4663, seq: entry.seq, previous: at.head, head, at: now(), key: small(historyKey.address) }));
    expect(await believed()).toBeNull();
    await sql("INSERT INTO canon_witness.history (seq, head, kind, key, data, actor) VALUES ($1, $2, 'decide', 'a', 'refund ', 'api')", [entry.seq, head]);
    await sql("INSERT INTO canon_witness.signatures VALUES ($1, $2, $3)", [entry.seq, now(), signature]);
    await sql("UPDATE canon_witness.state SET seq = $1, head = $2", [entry.seq, head]);
    expect(await believed()).toMatch(/the API decided this alone/);
  });

  it("a stolen checker decides nothing, with its login and its key", async () => {
    const api = await raw();
    for (const k of ["a", "b", "c"]) await api.register(k);
    await api.propose("c", `response ${h("genuine")}`);
    const { checker } = api;
    await checker.paid("a");
    await checker.never("b");
    // No proposal, a number of something else, and that of another payment.
    const [{ seq }] = await sql("SELECT seq::int AS seq FROM canon_witness.intents");
    for (const k of ["a", "b"]) for (const number of [0, 1, seq, seq + 1]) for (const data of ["refund ", "void ", `response ${h("x")}`]) await expect(checker.complete(k, number, data)).rejects.toMatchObject({ code: "CW012" });
    // One text is proposed, and it confirms that one or none.
    await checker.paid("c");
    await expect(checker.complete("c", seq, `response ${h("another")}`)).resolves.toBeDefined();
    expect((await sql("SELECT content_hash FROM canon_witness.payments WHERE key = 'c'"))[0].content_hash).toBe(h("genuine"));
    expect(await believed()).toMatch(/signature of the checker is not valid/);
    expect(await decisions()).toBe(1);
  });

  it("both together release nothing, approve no refund, and undo no fact", async () => {
    const api = await raw();
    await api.register("held");
    await api.checker.late("late", now() - 5_000, "a,b,c,5", [tx("late"), 1, 7, tx("block")]);
    await api.leave();
    const again = await raw();
    await again.register("open");
    for (const k of ["held", "late"]) {
      for (const data of [`response ${h("x")}`, "refund ", "void "]) expect(await again.propose(k, data)).toMatchObject({ decision: null });
      expect((await sql("SELECT count(*)::int AS n FROM canon_witness.intents WHERE key = $1", [k]))[0].n).toBe(0);
    }
    // Registered again, or late, is the same record and the same hold.
    await again.register("held").catch(() => {});
    expect(await sql("SELECT key, held, decision FROM canon_witness.payments WHERE key <> 'open' ORDER BY key")).toEqual([{ key: "held", held: "cold start", decision: null }, { key: "late", held: "unregistered", decision: null }]);
    // They can call a payment refundable, and that approves nothing.
    await sql("UPDATE canon_witness.history SET at = now() - interval '31 days' WHERE key = 'open'");
    expect(await again.decide("open", "refund")).toMatchObject({ decision: "refund" });
    expect((await sql("SELECT count(*)::int AS n FROM canon_witness.approvals WHERE action <> 'start'"))[0].n).toBe(0);
    await expect(again.checker.fact("open", "refund_paid_final", `${`0x${"a".repeat(40)}`} 5 ${tx("r")} 0 7 ${tx("block")}`)).rejects.toMatchObject({ code: "CW012" });
    for (const [kind, data] of [["never_paid_final", `expired - 7 ${tx("block")}`], ["paid_final", `${`0x${"a".repeat(40)}`} 9 ${tx("open")} 0 7 ${tx("block")}`]] as const) await expect(again.checker.fact("open", kind, data)).rejects.toMatchObject({ code: "CW012" });
    expect(await problems()).toEqual([]);
  });

  /** Each of these is refused, and works once the rules against it are taken away. */
  it.each<[string, [string, string, string][], () => Promise<unknown>]>([
    ["the checker completes only what is proposed", [["confirm", "WHERE key = p_key AND seq = p_proposal", "WHERE key = p_key"]], async () => {
      const api = await raw();
      await api.register("k");
      await api.propose("k", `response ${h("x")}`);
      await api.checker.paid("k");
      return api.checker.complete("k", 1, `response ${h("x")}`);
    }],
    ["a refund is for a payment that was made", [["confirm", "THEN paid IS NOT NULL AND (p.closed", "THEN true AND (p.closed"]], async () => {
      const api = await raw();
      await api.register("k");
      await agree(sql, "close", "k");
      await api.propose("k", "refund ");
      return api.checker.force("k");
    }],
    ["a void is for one that never can be", [["confirm", "never IS NOT NULL AND p.late_transaction IS NULL", "true"]], async () => {
      const api = await raw();
      await api.register("k");
      await api.propose("k", "void ");
      return api.checker.force("k");
    }],
    ["a response is for exactly what was agreed", [["confirm", "starts_with(coalesce(paid, seen), terms) WHEN", "true WHEN"]], async () => {
      const api = await raw();
      await api.register("k");
      await api.propose("k", `response ${h("x")}`);
      await api.checker.fact("k", "paid_final", `0x${"c3".repeat(20)} 9 ${tx("k")} 0 7 ${tx("block")}`);
      return api.checker.force("k");
    }],
    ["a payment that was never made is not one that was", [["state_fact", "f.kind = 'never_paid_final'))", "false))"]], async () => {
      const api = await raw();
      await api.register("k");
      await api.checker.never("k");
      return api.checker.paid("k").then(() => true);
    }],
    ["nor the other way round", [["state_fact", "f.kind = 'paid_final')))", "false)))"]], async () => {
      const api = await raw();
      await api.register("k");
      await api.checker.paid("k");
      return api.checker.never("k");
    }],
    ["one transfer pays for one call", [["state_fact", "split_part(f.data, ' ', 4) = split_part(p_data, ' ', 4))", "false)"]], async () => {
      const api = await raw();
      for (const k of ["k", "l"]) await api.register(k);
      const fact = `0x${"c3".repeat(20)} 1 ${tx("k")} 0 7 ${tx("block")}`;
      await sql("DROP INDEX canon_witness.facts_split_part_split_part1_idx").catch(() => {});
      await api.checker.fact("k", "paid_final", fact);
      return api.checker.fact("l", "paid_final", fact);
    }],
    ["a fact is never changed", [["state_fact", "ELSIF known <> p_data THEN", "ELSIF false THEN"]], async () => {
      const api = await raw();
      await api.register("k");
      await api.checker.paid("k");
      return api.checker.fact("k", "paid_final", `0x${"c3".repeat(20)} 1 ${tx("other")} 0 7 ${tx("block")}`);
    }],
    ["a refund is paid back only after two people agreed", [["state_fact", "p_kind = 'refund_paid_final' AND NOT canon_witness._repaid(p_key)", "false"]], async () => {
      const api = await raw();
      await api.register("k");
      return api.checker.fact("k", "refund_paid_final", `0x${"c3".repeat(20)} 1 ${tx("k")} 0 7 ${tx("block")}`);
    }],
    ["while everything is stopped, the API's proposals wait", [["state_fact", "IF s.frozen AND NOT", "IF false AND NOT"], ["confirm", "IF s.frozen AND i.origin = 'api' THEN", "IF false THEN"], ["confirm", "(p.held IS NOT NULL AND NOT (what = 'void' AND i.origin = 'operators'))", "false"]], async () => {
      const api = await raw();
      await api.register("k");
      await api.propose("k", `response ${h("x")}`);
      await sql("SELECT canon_witness.freeze($1, 'test')", [WITNESS_VERSION], "alice");
      await api.checker.paid("k");
      return api.checker.force("k");
    }],
    ["the checker knows the whole history", [["_checking", "IF s.seq <> p_seq OR s.head <> p_head THEN", "IF false THEN"]], async () => {
      const api = await raw();
      await api.register("k");
      const [{ seq, head }] = await sql("SELECT seq::int AS seq, head FROM canon_witness.history ORDER BY seq LIMIT 1");
      return api.checker.fact("k", "never_paid_final", `expired - 7 ${tx("block")}`, { at: { seq, head } });
    }],
    ["the checker works with the server that operators confirmed", [["_checking", "IF s.server IS DISTINCT FROM canon_witness._server() THEN", "IF false THEN"]], async () => {
      const api = await raw();
      await api.register("k");
      await sql("UPDATE canon_witness.state SET server = 'another'");
      return api.checker.never("k").finally(() => sql("UPDATE canon_witness.state SET server = canon_witness._server()"));
    }],
    ["whatever the checker adds is signed", [["_checked", "!~ '^0x[0-9a-f]{130}$'", "= 'x'"]], async () => {
      const api = await raw();
      await api.register("k");
      return api.checker.fact("k", "never_paid_final", `expired - 7 ${tx("block")}`, { signature: "0x" });
    }],
    ["nothing begins without a key for the checker", [["open", "->'terms'->>'checker' IS NULL THEN", "->'terms'->>'none' = 'x' THEN"]], async () => {
      await sql("DELETE FROM canon_witness.lists; UPDATE canon_witness.state SET lease_until = '-infinity'");
      const none = await firstList("x", { checker: null });
      await sql("INSERT INTO canon_witness.lists VALUES (1, $1, $2)", [pinOf(none).hash, JSON.stringify(none)]);
      return raw();
    }],
  ])("the rule that %s is what stops the attack", async (_, rules, attack) => {
    const template = name;
    const fresh = async (i: number) => {
      name = `${template}_${i}`;
      await server.sql(`CREATE DATABASE ${name} TEMPLATE ${template}`);
      await sql("UPDATE canon_witness.state SET server = canon_witness._server()");
      for (const [fn, from, to] of rules.slice(0, i)) {
        const [{ source }] = await sql("SELECT pg_get_functiondef(oid) AS source FROM pg_proc WHERE proname = $1 AND pronamespace = 'canon_witness'::regnamespace ORDER BY pronargs DESC", [fn]);
        expect(source.split(from), `${fn}: ${from}`).toHaveLength(2);
        await sql(source.replace(from, to));
      }
    };
    const works = () => attack().then(Boolean, (error) => {
      if (/^CW/.test(error.code)) return false;
      throw error;
    });
    for (let i = 0; i <= rules.length; i++) {
      await fresh(i);
      expect(await works(), `without ${i} of ${rules.length} rules`).toBe(i === rules.length);
    }
  }, 30_000);

  it("two hundred races between a response, a refund and a void, with two checkers, give one decision each", async () => {
    const api = await raw();
    const [one, two] = [standIn(sql), standIn(sql)];
    const seen: Record<string, number> = {};
    const patient = async (work: () => Promise<unknown>) => {
      for (let tries = 0; tries < 60; tries++)
        try {
          return await work();
        } catch (error) {
          const { code } = error as { code?: string };
          if (!code?.startsWith("CW")) throw error;
          if (code !== "CW004") return null; // Refused: that side lost.
        }
      return null;
    };
    for (let i = 0; i < 200; i++) {
      const k = `r${i}`;
      if (i % 20 === 0) await sql("UPDATE canon_witness.state SET lease_until = now() + interval '1 minute'");
      await api.register(k);
      const [{ seq }] = await sql("SELECT seq::int AS seq FROM canon_witness.state");
      expect(seq).toBeGreaterThan(0);
      await api.propose(k, `response ${h(k)}`);
      const isPaid = i % 2 === 0;
      if (i % 4 < 2) await agree(sql, "close", k);
      await Promise.all([patient(() => (isPaid ? one.paid(k) : one.never(k))), patient(() => (i % 3 ? two.paid(k) : two.never(k)))]);
      const wanted = await sql("SELECT seq::int AS seq, data FROM canon_witness.intents WHERE key = $1", [k]);
      await Promise.all(wanted.flatMap(({ seq: at, data }) => [one, two].map((checker) => patient(() => checker.complete(k, at, data)))));
      // The API lost its place, because others wrote. It reads on.
      const [p] = await sql("SELECT decision, closed FROM canon_witness.payments WHERE key = $1", [k]);
      const [{ n: made }] = await sql("SELECT count(*)::int AS n FROM canon_witness.history WHERE kind = 'decide' AND key = $1", [k]);
      expect(made).toBe(p.decision ? 1 : 0);
      const known = Object.fromEntries((await sql("SELECT kind, data FROM canon_witness.facts WHERE key = $1", [k])).map((f) => [f.kind, f.data]));
      expect(Object.keys(known)).toHaveLength(1);
      if (p.decision) expect(p.decision).toBe(p.closed ? "refund" : "response");
      if (known.never_paid_final) expect(p.decision).toBeNull();
      else expect(p.decision).not.toBeNull();
      seen[p.decision ?? "none"] = (seen[p.decision ?? "none"] ?? 0) + 1;
    }
    for (const what of ["response", "refund", "none"]) expect(seen[what], JSON.stringify(seen)).toBeGreaterThan(20);
    expect(await problems()).toEqual([]);
    expect(await believed()).toBeNull();
  }, 120_000);

  it("a witness that goes on from version 6: older decisions stand, a closing goes on as a proposal, and nothing changes there and back", async () => {
    name = `old${n}`;
    await server.sql(`CREATE DATABASE ${name} TEMPLATE v1`);
    await sql("UPDATE canon_witness.state SET server = canon_witness._server()");
    const { readFileSync, readdirSync } = await import("node:fs");
    const file = (path: string) => readFileSync(new URL(`../../witness/${path}`, import.meta.url), "utf8");
    for (const upgrade of readdirSync(new URL("../../witness/upgrades", import.meta.url)).sort().filter((f) => f >= "0002" && f < "0007")) await sql(file(`upgrades/${upgrade}`));
    await sql("UPDATE canon_witness.state SET server = canon_witness._server()");
    const [{ deployment }] = await sql("SELECT deployment FROM canon_witness.state");
    list = await firstList(deployment);
    const { listText } = await import("@canon/core");
    const { message, sign } = await import("./operators.js");
    const m = await message(sql, "start", "1", { content: pinOf(list).hash });
    await sql("SELECT canon_witness.establish(6, $1, $2, $3)", [JSON.stringify(m), JSON.stringify(Object.fromEntries(await Promise.all(["alice", "bob", "carol"].map(async (who) => [who, await sign(m, who)])))), listText(list)]);
    const old = rawApi(sql as never);
    await old.open(6);
    for (const k of ["answered", "refunded", "closed", "open"]) await old.change("register", k, now() + 800, `${PARTIES.payer},${PARTIES.asset},${PARTIES.payTo},${k.length}`, true);
    await old.decide("answered", "response", h("x"));
    const close = async (k: string) => {
      const c = await message(sql, "close", k);
      const [{ id }] = await sql("SELECT canon_witness.request(6, $1, $2, NULL) AS id", [JSON.stringify(c), await sign(c, "alice")], "alice");
      await sql("SELECT canon_witness.approve($1, $2, $3)", [id, c.content, await sign(c, "bob")], "bob");
    };
    for (const k of ["refunded", "closed"]) await close(k);
    await old.decide("refunded", "refund");
    await old.leave();
    expect((await as((client) => examine(client))).problems).toEqual([]);
    const records = async () => JSON.stringify([await sql("SELECT seq, head, kind, key, data, actor, at FROM canon_witness.history WHERE kind NOT IN ('upgrade', 'downgrade') ORDER BY seq"), await sql("SELECT key, decision, content_hash, held, terms, epoch, closed FROM canon_witness.payments ORDER BY key"), await sql("SELECT * FROM canon_witness.signatures ORDER BY seq")]);
    const before = await records();
    await as((client) => migrate(client, "upgrade", {}));
    expect(await sql("SELECT key, origin, data FROM canon_witness.intents")).toEqual([{ key: "closed", origin: "operators", data: "refund " }]);
    expect(await records()).toBe(before);
    await as((client) => migrate(client, "downgrade", {}));
    expect(await records()).toBe(before);
    await as((client) => migrate(client, "upgrade", {}));
    expect(await records()).toBe(before);
    expect(await problems()).toEqual([]);
    expect(await believed()).toBeNull();
    // Nobody has to propose again what two people had agreed on. The checker finds that it was paid, and completes it.
    await agree(sql, "confirm");
    await standIn(sql).confirm("closed");
    expect(await sql("SELECT decision FROM canon_witness.payments WHERE key = 'closed'")).toEqual([{ decision: "refund" }]);
    // From here on there is no way back that would forget who decided what.
    await expect(as((client) => migrate(client, "downgrade", {}))).rejects.toThrow(/only go forward/);
    await expect(sql(file("downgrades/0007_checker.sql"))).rejects.toThrow();
    // And no older API gets in.
    for (const version of [1, 5, 6]) await expect(sql("SELECT * FROM canon_witness.open('h', $1, $2, 1, 'x', 0, 1, 'x')", [randomUUID(), version], "api")).rejects.toMatchObject({ code: "CW011" });
    expect(await problems()).toEqual([]);
    expect(await believed()).toBeNull();
    expect(checkerKey.address).not.toBe(historyKey.address);
  }, 60_000);
});
