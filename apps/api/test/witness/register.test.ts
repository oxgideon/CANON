// What is left when keys are stolen, providers lie, records go back in time, or a server stops in the middle. Local chain,
// software keys, and both keepers on one machine: independent keepers and a real register are for M11 to show.
import { createServer, type Server as Http } from "node:http";
import type { AddressInfo } from "node:net";
import { type CanonicalEnvelope, type ChainContext, type KeeperClient, type OperatorList, type Reader, type Release, canonicalJson, contentHash, createChain, followLists, keeperClient, listText, paymentId, randomNonce, readJournal, readRegister, refundNonce, registerCall, sealText, signEnvelope, tagOf, verifyPaidResponse } from "@canon/core";
import { type Hex, type LocalAccount, createWalletClient, getAddress, http } from "viem";
import { privateKeyToAccount } from "viem/accounts";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { loadConfig } from "../../src/config.js";
import { draftReopen } from "../../src/journal.js";
import { type OnRecord, assertRefundPublic } from "../../src/refunds.js";
import { type ReleaseOptions, Releaser } from "../../src/release.js";
import { accounts, key } from "../harness.js";
import { HAS_CLUSTERS } from "./cluster.js";
import { PUBLISHER_KEY } from "./keepers.js";
import { type Lab, type Made, type Paid, type Signers, createLab, thief } from "./lab.js";
import { pinOf, seconds } from "./operators.js";
import { until } from "./world.js";

const why = (answer: { ok: boolean; why?: string }) => (answer.ok ? "recorded" : (answer.why as string));

/** A provider that shows one payment which never was, made from a real one, and is honest about all else. */
async function startLiar(target: string, real: Paid, never: Paid): Promise<{ url: string; server: Http }> {
  const swap = (text: string, from: Paid, to: Paid) => text.replaceAll(from.transaction, to.transaction).replaceAll(from.nonce, to.nonce);
  const server = createServer(async (request, reply) => {
    let body = "";
    for await (const part of request) body += part;
    const answer = await fetch(target, { method: "POST", headers: { "content-type": "application/json" }, body: swap(body, never, real) }).then((r) => r.text(), () => "");
    reply.setHeader("content-type", "application/json").end(body.includes(never.transaction) || body.includes(never.nonce) ? swap(answer, real, never) : answer);
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  return { url: `http://127.0.0.1:${(server.address() as AddressInfo).port}`, server };
}

describe.skipIf(!HAS_CLUSTERS)("stolen keys and lying providers", () => {
  let lab: Lab;
  let wallet: ReturnType<typeof createWalletClient>;
  beforeAll(async () => {
    lab = await createLab();
    wallet = createWalletClient({ account: privateKeyToAccount(PUBLISHER_KEY), transport: http(lab.chain.rpcUrl) });
  }, 120_000);
  afterAll(() => lab?.close(), 60_000);
  /** With the publisher's own key, past the keepers. */
  const publish = async (kind: "response" | "refund", payment: Hex, body: Hex) => {
    const { timestamp } = await lab.chain.test.getBlock();
    const hash = await wallet.sendTransaction({ account: wallet.account!, chain: null, to: lab.register.contract, data: registerCall(kind, [{ tag: tagOf(lab.place.deployment, payment), body }], Number(timestamp)).data, gas: 500_000n });
    expect((await lab.chain.test.waitForTransactionReceipt({ hash })).status).toBe("success");
    return { id: Number(await lab.chain.read("CanonRegistry", "CanonRegistry", lab.register.contract, "checkpointCount", [])), transaction: hash };
  };

  it("all 256 sets: a client with an honest provider never takes a response for a payment that was not made", async () => {
    const names = ["api", "checker", "keeper 1", "keeper 2", "publisher", "provider of keeper 1", "provider of keeper 2", "provider of the client"];
    const won: string[][] = [];
    let sets = 0;
    const honest = lab.keepers.change.map((c) => ({ ...c }));
    for (let lies = 0; lies < 4; lies++) {
      const real = await lab.payOne();
      const never: Paid = { ...real, ...(await lab.authorize()), transaction: contentHash(`never ${lies}`) };
      const liar = await startLiar(lab.chain.rpcUrl, real, never);
      const lying = createChain({ ...loadConfig({}).chain, rpcUrl: liar.url }).client as Reader;
      for (const i of [0, 1] as const) {
        await lab.keepers.stop(i);
        lab.keepers.change[i] = { ...honest[i], ...(lies & (1 << i) && { chain: { ...loadConfig({}).chain, rpcUrl: liar.url } }) };
      }
      await Promise.all([lab.keepers.start(0), lab.keepers.start(1)]);
      await lab.keepers.ready();
      const rules = await lab.rules();
      for (const signed of [0, 1, 2, 3]) {
        const by: Signers = { ...lab.signers, api: signed & 1 ? lab.signers.api : thief(), checker: signed & 2 ? lab.signers.checker : thief() };
        const { bundle, sealed, envelope } = await lab.bundle(never, { by });
        const payment = paymentId(never.key);
        // What the real keepers say to it.
        const [first, second] = lab.keepers.clients;
        const one = await first.respond(bundle, sealed);
        const two = one.ok ? await second.recorded(payment) : null;
        expect(one.ok, `keeper 1, lies ${lies}, signed ${signed}`).toBe(signed === 3 && !!(lies & 1));
        if (one.ok) expect(two!.ok, `keeper 2, lies ${lies}`).toBe(!!(lies & 2));
        const receipt = one.ok ? one.receipt : { seq: 9_999, head: contentHash("x"), epoch: 1, kind: "response", payment, body: contentHash(canonicalJson(bundle)) };
        const forged = await Promise.all(lab.signers.keepers.map((keeper) => lab.sign("Receipt", receipt, keeper) as Promise<Hex>));
        const strangers = await Promise.all([thief(), thief()].map((keeper) => lab.sign("Receipt", receipt, keeper) as Promise<Hex>));
        const byItself = one.ok && two?.ok ? await until(() => first.recorded(payment), (a) => a.ok && a.register !== null).then((a) => (a.ok ? a.register : null)) : null;
        // A thief of the publisher's key can add anything. That is seen by everyone, and the keepers stop: see below.
        const place = byItself ?? (signed === 3 ? await publish("response", payment, receipt.body) : { id: 1, transaction: contentHash("none") });
        for (let keys = 0; keys < 8; keys++) for (const clientLies of [false, true]) {
          sets++;
          const [k1, k2, publisher] = [!!(keys & 1), !!(keys & 2), !!(keys & 4)];
          // The second keeper follows a stolen first one, and then believes its provider.
          const follows = signed === 3 && k1 && !!(lies & 2);
          const release: Release = { bundle, receipt, signatures: [one.ok ? one.signature : k1 ? forged[0]! : strangers[0]!, two?.ok ? two.signature : k2 || follows ? forged[1]! : strangers[1]!], register: byItself || publisher ? place : { id: 1, transaction: contentHash("none") } };
          const { status } = await verifyPaidResponse({ ...envelope, release }, { rules, client: clientLies ? lying : lab.client });
          if (status !== "valid") continue;
          won.push(names.filter((_, i) => [signed & 1, signed & 2, k1, k2, publisher, lies & 1, lies & 2, clientLies][i]));
        }
      }
      liar.server.close();
      // Whatever was put into the register past the keepers stopped them. The next round starts with new ones.
      await lab.close();
      lab = await createLab();
      wallet = createWalletClient({ account: privateKeyToAccount(PUBLISHER_KEY), transport: http(lab.chain.rpcUrl) });
    }
    expect(sets).toBe(256);
    expect(won.length).toBeGreaterThan(0); // Otherwise the test proves nothing about the lying client.
    for (const set of won) expect(set, set.join(" + ")).toEqual(expect.arrayContaining(["api", "checker", "provider of the client"]));
    // The first keeper is always among them, by its key or by its provider, and so is the second.
    for (const set of won) for (const n of [1, 2]) expect(set.some((name) => name.endsWith(`keeper ${n}`)), set.join(" + ")).toBe(true);
  }, 400_000);

  it("who has the publisher's key can stop everything, and make nothing count", async () => {
    const paid = await lab.payOne();
    await publish("response", paymentId(paid.key), contentHash("an invention"));
    expect(why(await lab.refund(paid))).toMatch(/stopped/);
    await until(() => lab.keepers.clients[1].state(), (s) => s.frozen !== null);
    const { bundle, sealed } = await lab.bundle(paid);
    expect(why(await lab.keepers.clients[0].respond(bundle, sealed))).not.toBe("recorded");
    // Two operators and the checker agree what it was, exactly.
    expect(why(await lab.reopen((s) => ({ ...s, lost: [] })))).toMatch(/other outcomes than were agreed/);
    expect(why(await lab.reopen((s) => ({ ...s, outcomes: contentHash("x") })))).not.toBe("recorded");
    expect(why(await lab.reopen((s) => s, { by: ["alice"] }))).toMatch(/two persons/);
    // Two operators alone cannot either. The checker has to have found the same at the witness.
    const { checker } = lab.signers;
    lab.signers.checker = thief();
    expect(why(await lab.reopen())).toMatch(/the checker did not sign it/);
    lab.signers.checker = checker;
    expect(why(await lab.reopen())).toBe("recorded");
    expect((await lab.keepers.clients[0].state()).epoch).toBe(2);
    // The payment that it was about stays without a response, and nobody can be paid for it unseen. Others go on.
    expect(why(await lab.keepers.clients[0].respond(...((b) => [b.bundle, b.sealed] as const)(await lab.bundle(paid))))).not.toBe("recorded");
    expect(await lab.check((await lab.respond(await lab.payOne())).response)).toMatchObject({ status: "valid" });
    // An old signature from before is worth nothing in the new epoch.
    const other = await lab.payOne();
    const old = await lab.bundle(other, { change: { epoch: 1 } });
    expect(why(await lab.keepers.clients[0].respond(old.bundle, old.sealed))).not.toBe("recorded");
  }, 90_000);

  it("a refund is not signed for if the public register had a response to the payment before it, even if people agreed about that entry", async () => {
    const [paid, next] = (await lab.pay(2)) as [Paid, Paid];
    const payment = paymentId(paid.key);
    const { payer, asset, vault, amountUnits, transactionHash, logIndex } = await lab.record(paid);
    const original = { key: paid.key, payer: getAddress(payer), asset: getAddress(asset), vault: getAddress(vault), amountUnits, transactionHash, logIndex };
    const chainAt = (rpcUrl: string) => createChain({ ...loadConfig({}).chain, rpcUrl });
    const record: OnRecord = { keepers: lab.keepers.clients, pin: pinOf(lab.list), chains: [chainAt(lab.chain.rpcUrl), chainAt(lab.chain.rpcUrl.replace("127.0.0.1", "localhost"))] };
    const restart = async (publisherKey: Hex | null) => {
      await lab.keepers.stop(0);
      lab.keepers.change[0] = { publisherKey };
      await lab.keepers.start(0);
      await lab.keepers.ready();
    };
    // The refund is on record at both keepers, and somebody with the publisher's key is faster than the publisher.
    await restart(null);
    expect(why(await lab.refund(paid))).toBe("recorded");
    await publish("response", payment, contentHash("an invention"));
    // They look at the register before each new outcome.
    expect(why(await lab.refund(next))).toMatch(/stopped/);
    await until(() => Promise.all(lab.keepers.clients.map((c) => c.state())), (states) => states.every(({ frozen }) => frozen !== null));
    expect(why(await lab.reopen())).toBe("recorded");
    await restart(PUBLISHER_KEY);
    await until(() => lab.keepers.clients[1].refundReceipt(payment), (a) => a.ok && a.register !== null);
    await lab.chain.test.mine({ blocks: 3 });
    // Nobody is stopped, nothing is lost, and the refund is public. Only the order shows what is wrong.
    expect((await lab.keepers.clients[0].state()).frozen).toBeNull();
    await expect(assertRefundPublic(record, original, lab.refundWallet, lab.list)).rejects.toThrow(/has a response to this payment, from before the refund/);
  }, 60_000);

  it("an entry that nobody can explain stops the keepers, until people agreed to pass over it", async () => {
    const paid = await lab.payOne();
    const { timestamp } = await lab.chain.test.getBlock();
    const { data } = registerCall("response", [{ tag: tagOf(lab.place.deployment, paymentId(paid.key)), body: contentHash("x") }], Number(timestamp));
    // The same call, without what tells everyone what it is about. It could hide an outcome of any payment.
    const hash = await wallet.sendTransaction({ account: wallet.account!, chain: null, to: lab.register.contract, data: data.slice(0, 2 + 2 * (4 + 4 * 32)) as Hex, gas: 500_000n });
    expect((await lab.chain.test.waitForTransactionReceipt({ hash })).status).toBe("success");
    expect(why(await lab.refund(paid))).toMatch(/nobody can explain entry|stopped/);
    expect((await lab.keepers.clients[0].state()).frozen).toMatch(/nobody can explain entry/);
    expect(why(await lab.reopen((s) => ({ ...s, ignored: [] })))).toMatch(/other outcomes than were agreed/);
    expect(why(await lab.reopen())).toBe("recorded");
    // Only this one is passed over, and the payment is as free as before.
    expect(await lab.check((await lab.respond(paid)).response)).toMatchObject({ status: "valid" });
  }, 60_000);

  it("a reorganization takes an entry out of the register: it goes in again, and nobody stops", async () => {
    const [paid, after] = (await lab.pay(2)) as [Paid, Paid];
    const was = await lab.chain.test.snapshot();
    const { response } = await lab.respond(paid);
    expect(await lab.check(response)).toMatchObject({ status: "valid" });
    await lab.chain.test.revert({ id: was });
    // In the other chain it is later, so the same entry is another transaction.
    await lab.chain.test.increaseTime({ seconds: 30 });
    await lab.chain.test.mine({ blocks: 1 });
    const place = await until(() => lab.keepers.clients[0].recorded(paymentId(paid.key)), (a) => a.ok && a.register !== null && a.register.transaction !== response.release.register.transaction);
    const { release, ...envelope } = response;
    expect(await lab.check({ ...envelope, release: { ...release, register: place.ok ? place.register! : release.register } })).toMatchObject({ status: "valid" });
    expect(await lab.check((await lab.respond(after)).response)).toMatchObject({ status: "valid" });
    expect((await lab.keepers.clients[0].state()).frozen).toBeNull();
  }, 60_000);

  it("a provider that leaves out an entry of the register is not believed", async () => {
    for (const paid of await lab.pay(3)) await lab.respond(paid);
    const rules = await lab.rules();
    const toBlock = await lab.chain.test.getBlockNumber({ cacheTime: 0 });
    const { last, entries } = await readRegister(lab.client, rules, { toBlock });
    expect(last).toBeGreaterThan(2);
    expect(entries.length).toBeGreaterThan(2);
    for (const id of [1, last - 1, last]) {
      const hiding = { ...lab.client, getContractEvents: async (ask: any) => ((await lab.client.getContractEvents(ask)) as any[]).filter(({ args }) => Number(args.id) !== id) } as unknown as Reader;
      await expect(readRegister(hiding, rules, { toBlock }), `without entry ${id}`).rejects.toThrow(/this provider (does not show|shows)/);
    }
  }, 60_000);

  it("after a refund is public, nobody can make a response count, with all the keys that there are", async () => {
    const paid = await lab.payOne();
    expect(why(await lab.refund(paid))).toBe("recorded");
    const payment = paymentId(paid.key);
    await until(() => lab.keepers.clients[0].refundReceipt(payment), (a) => a.ok && a.register !== null);
    const { bundle, envelope } = await lab.bundle(paid);
    const { epoch } = await lab.keepers.clients[0].state();
    const receipt = { seq: 9_999, head: contentHash("x"), epoch, kind: "response", payment, body: contentHash(canonicalJson(bundle)) };
    const signatures = (await Promise.all(lab.signers.keepers.map((keeper) => lab.sign("Receipt", receipt, keeper)))) as [Hex, Hex];
    const register = await publish("response", payment, receipt.body);
    expect(await lab.check({ ...envelope, release: { bundle, receipt, signatures, register } })).toMatchObject({ status: "invalid", reason: expect.stringMatching(/refund/) });
  }, 60_000);
});

describe.skipIf(!HAS_CLUSTERS)("what a client checks by itself", () => {
  let lab: Lab;
  beforeAll(async () => void (lab = await createLab()), 120_000);
  afterAll(() => lab?.close(), 60_000);

  it("only an operator or the checker can stop the keepers, and nobody follows what is recorded after that", async () => {
    const [first] = lab.keepers.clients;
    const paid = await lab.payOne();
    // As the second keeper, the checker or an owner would read it.
    const entry = async (how: Made = {}) => {
      const { bundle } = await lab.bundle(paid, how);
      const { journal } = await readJournal(first, pinOf(lab.list));
      return journal.follow(journal.next("response", paymentId(paid.key), bundle.proposal.request, canonicalJson(bundle)), false);
    };
    expect(await entry()).toBeNull();
    expect(await entry({ change: { seq: 9_999 } })).toMatch(/for another history/);
    expect(await entry({ change: { head: contentHash("x") } })).toMatch(/for another history/);
    const signers: [string, LocalAccount][] = [["a stranger", thief()], ["the API", lab.signers.api], ["a keeper", lab.signers.keepers[1]], ["the publisher", privateKeyToAccount(PUBLISHER_KEY)]];
    for (const [name, by] of signers) expect(why(await lab.freeze("no reason", by)), name).toMatch(/neither an operator nor the checker/);
    expect((await first.state()).frozen).toBeNull();
    expect(why(await lab.freeze("a reason", lab.signers.checker))).toBe("recorded");
    expect((await first.state()).frozen).toBe("a reason");
    expect(await entry()).toBe("the journal was stopped");
    expect(why(await lab.reopen())).toBe("recorded");
    expect(await entry()).toBeNull();
  }, 60_000);

  it("with the keys of both keepers and of the publisher, and a payment that was made, nobody else's word can be replaced", async () => {
    const [paid, elsewhere] = (await lab.pay(2)) as [Paid, Paid];
    const payment = paymentId(paid.key);
    const { epoch } = await lab.keepers.clients[0].state();
    // The owner of the contract can let somebody else publish. That is not whom the operators approved.
    const [publisher, unknown] = [privateKeyToAccount(PUBLISHER_KEY), accounts.stranger];
    await lab.chain.send("CanonRegistry", "CanonRegistry", lab.register.contract, "setSigner", [unknown.address, true]);
    const release = async (how: Made, change: object = {}, by = publisher) => {
      const { bundle, envelope } = await lab.bundle(paid, how);
      const receipt = { seq: 9_999, head: contentHash("x"), epoch, kind: "response", payment, body: contentHash(canonicalJson(bundle)), ...change };
      const signatures = (await Promise.all(lab.signers.keepers.map((keeper) => lab.sign("Receipt", receipt, keeper)))) as [Hex, Hex];
      const { timestamp } = await lab.chain.test.getBlock();
      const { data } = registerCall("response", [{ tag: tagOf(lab.place.deployment, payment), body: receipt.body }], Number(timestamp));
      const transaction = await createWalletClient({ account: by, transport: http(lab.chain.rpcUrl) }).sendTransaction({ chain: null, to: lab.register.contract, data, gas: 500_000n });
      expect((await lab.chain.test.waitForTransactionReceipt({ hash: transaction })).status).toBe("success");
      const id = Number(await lab.chain.read("CanonRegistry", "CanonRegistry", lab.register.contract, "checkpointCount", []));
      return lab.check({ ...envelope, release: { bundle, receipt, signatures, register: { id, transaction } } });
    };
    // Everything as it should be. Without this the rest would prove nothing.
    expect(await release({})).toMatchObject({ status: "valid" });

    const refused = async (why: RegExp, ...args: Parameters<typeof release>) => expect(await release(...args), String(why)).toMatchObject({ status: "invalid", reason: expect.stringMatching(why) });
    await refused(/the API did not propose it/, { by: { ...lab.signers, api: thief() }, envelope: await lab.envelope(paid) });
    await refused(/the checker did not confirm it/, { by: { ...lab.signers, checker: thief() } });
    await refused(/the checker confirmed something else/, { confirm: { content: contentHash("x") } });
    await refused(/the proposal is not in order/, { change: { expiresAt: seconds() + 86_400 } });
    await refused(/the checker confirmed something else|the proposal is not in order/, { change: { payment: paymentId(elsewhere.key) } });
    await refused(/another text was recorded/, { change: { content: contentHash("x") } });
    await refused(/signer|signed/i, { envelope: await lab.envelope(paid, thief()) });
    await refused(/it names another payment/, { envelope: await lab.envelope(elsewhere) });
    await refused(/nobody paid for it/, { envelope: (await signEnvelope(lab.payload, { chainId: 4663, ttlSeconds: 300, nonce: randomNonce(), payment: null, now: new Date() }, lab.signers.api)) as CanonicalEnvelope });
    await refused(/the keepers recorded something else/, {}, { body: contentHash("x") });
    await refused(/the keepers recorded something else/, {}, { kind: "refund" });
    await refused(/the keepers recorded something else/, {}, { epoch: epoch - 1 });
    await refused(/the keepers recorded something else/, {}, { payment: paymentId(elsewhere.key) });
    await refused(/nobody with a key that counted then/, {}, {}, unknown);
  }, 90_000);

  it("two operators cannot take away the register or the archive with a new list, and nobody follows one that does", async () => {
    const { list } = lab;
    const next: OperatorList = { ...list, version: 2, previous: contentHash(listText(list)) };
    const publish = async (made: OperatorList) => {
      const { approval, signatures } = await lab.agree("list", String(made.version), made);
      return { document: listText(made), approval, signatures };
    };
    const first = { document: listText(list), approval: null, signatures: null };
    const register = lab.register;
    expect(await followLists(pinOf(list), [first, await publish({ ...next, terms: { ...next.terms, register: { ...register, api: thief().address.toLowerCase() as Hex } } })])).toHaveLength(2);
    const { register: _, ...without } = next.terms;
    const bad: [RegExp, OperatorList][] = [
      [/cannot be left or replaced/, { ...next, terms: without }],
      [/cannot be left or replaced/, { ...next, terms: { ...next.terms, register: { ...register, contract: thief().address.toLowerCase() as Hex } } }],
      [/cannot be left or replaced/, { ...next, terms: { ...next.terms, register: { ...register, since: register.since + 1 } } }],
      [/archive is fixed/, { ...next, terms: { ...next.terms, archive: contentHash("x") } }],
      [/does not follow/, { ...next, version: 3 }],
      [/does not follow/, { ...next, previous: contentHash("x") }],
    ];
    for (const [reason, made] of bad) {
      const published = await publish(made);
      await expect(followLists(pinOf(list), [first, published]), String(reason)).rejects.toThrow(reason);
      expect(why(await lab.keepers.clients[0].list(published))).toMatch(reason);
    }
    // Signed for another list than the one that is handed out.
    const honest = await publish(next);
    for (const change of [{ target: "3" }, { content: contentHash("x") }, { action: "record" }] as const) await expect(followLists(pinOf(list), [first, { ...honest, approval: { ...honest.approval, ...change } as never }])).rejects.toThrow(/was signed/);
    await expect(followLists(pinOf(list), [first, { ...(await publish(next)), document: listText({ ...next, terms: { ...next.terms, discountsBps: next.terms.discountsBps.map((d) => d + 1) } }) }])).rejects.toThrow(/another list was signed/);
  }, 60_000);
});

describe.skipIf(!HAS_CLUSTERS)("keepers without the archive that operators approved", () => {
  it("record nothing yet, because the payment could have been decided before them", async () => {
    const text = canonicalJson({ format: "CANON archive/1", deployment: "another", chainId: 4663, responses: [], signers: [], decisions: [] });
    const lab = await createLab({ terms: { archive: contentHash(text) } });
    try {
      const paid = await lab.payOne();
      const { bundle, sealed } = await lab.bundle(paid);
      // It waits, and nothing is written. An entry that is false can never be taken back.
      expect(await lab.keepers.clients[0].respond(bundle, sealed)).toMatchObject({ ok: false, waits: true, why: expect.stringMatching(/the archive has to come first/) });
      expect((await lab.keepers.clients[0].state()).seq).toBe(1);
      expect(why(await lab.refund(paid))).toMatch(/the archive has to come first/);
      // One of another deployment stays out, even if two operators approved it by mistake.
      expect(why(await lab.keepers.running[0]!.keeper.addArchive(text))).toMatch(/another deployment/);
      expect((await lab.keepers.clients[0].state()).seq).toBe(1);
    } finally {
      await lab.close();
    }
  }, 120_000);
});

describe.skipIf(!HAS_CLUSTERS)("what the second keeper waits for", () => {
  let lab: Lab;
  let paid: Paid;
  beforeAll(async () => {
    lab = await createLab();
    paid = await lab.payOne();
    await lab.respond(paid);
  }, 120_000);
  afterAll(() => lab?.close(), 60_000);
  const recorded = async () => why(await lab.keepers.clients[1].recorded(paymentId(paid.key)));

  it("it signs nothing more once the checker knows another journal, until people agreed", async () => {
    const [first, second] = lab.keepers.clients;
    const checkpoint = async (change: object = {}, by = lab.signers.checker) => {
      const { epoch, seq, head, outcomes } = await second.state();
      const message = { epoch, seq, head, outcomes, issuedAt: seconds(), ...change };
      return why(await second.checkpoint({ message, signature: (await lab.sign("Checkpoint", message, by)) as Hex }));
    };
    expect(await checkpoint()).toBe("recorded");
    // Nobody else can stop it, and an old message says nothing.
    expect(await checkpoint({ head: contentHash("x") }, thief())).toMatch(/the checker did not sign it/);
    expect(await checkpoint({ head: contentHash("x"), issuedAt: seconds() - 600 })).toMatch(/not from now/);
    expect(await recorded()).toBe("recorded");
    expect(await checkpoint({ head: contentHash("x") })).toMatch(/another one/);
    expect(await recorded()).toMatch(/the checker knows entry/);
    // It has no entry about that, so both still have the same history, and the ordinary way back works.
    expect((await second.state()).head).toBe((await first.state()).head);
    expect(why(await lab.freeze())).toBe("recorded");
    expect(why(await lab.reopen())).toBe("recorded");
    await until(() => second.state(), (s) => s.epoch === 2 && s.frozen === null);
    expect(await recorded()).toBe("recorded");
  }, 60_000);

  it("it looks for a payment itself before it signs a refund, and believes nothing that the first one did not get signed", async () => {
    const real = await lab.payOne();
    const never: Paid = { ...real, ...(await lab.authorize()), transaction: contentHash("never") };
    const liar = await startLiar(lab.chain.rpcUrl, real, never);
    const before = { ...lab.keepers.change[0] };
    await lab.keepers.stop(0);
    lab.keepers.change[0] = { ...before, chain: { ...loadConfig({}).chain, rpcUrl: liar.url } };
    await lab.keepers.start(0);
    await lab.keepers.ready();
    // Two operators and the first keeper were deceived about a payment that was never made.
    const { key: asked, transactionHash } = { key: never.key, transactionHash: never.transaction };
    const statement = { ...(await lab.record(real)), key: asked, transactionHash, nonce: refundNonce(lab.place.deployment, asked) };
    expect(why(await until(async () => lab.keepers.clients[0].refund(await lab.agree("record", asked, statement)), (a) => a.ok || !a.waits))).toBe("recorded");
    expect(why(await lab.keepers.clients[1].refundReceipt(paymentId(asked)))).toMatch(/this keeper does not see the payment/);
    expect(await until(() => lab.keepers.clients[0].refundReceipt(paymentId(asked)), (a) => a.ok)).toMatchObject({ ok: true, register: null });
    // Nor does it become public, however often the publisher looks.
    await new Promise((resolve) => setTimeout(resolve, 1_000));
    expect(await lab.keepers.clients[0].refundReceipt(paymentId(asked))).toMatchObject({ ok: true, register: null });
    liar.server.close();

    // The first keeper is stolen, and hands out an entry that the API never proposed.
    const target = await lab.payOne();
    const { bundle, sealed } = await lab.bundle(target, { by: { ...lab.signers, api: thief() } });
    const { journal } = await readJournal(lab.keepers.clients[0], pinOf(lab.list));
    const forged = journal.next("response", paymentId(target.key), bundle.proposal.request, canonicalJson(bundle));
    const thiefs = createServer(async (request, reply) => {
      const path = request.url as string;
      const answer = path === "/state" ? { ...(await lab.keepers.clients[0].state()), seq: forged.seq, head: forged.head } : path === `/entries?after=${journal.seq}` ? [forged] : path === `/text/${forged.payment}` ? { sealed } : await (await fetch(`${lab.keepers.urls[0]}${path}`)).json();
      reply.setHeader("content-type", "application/json").end(JSON.stringify(answer));
    });
    await new Promise<void>((resolve) => thiefs.listen(0, "127.0.0.1", resolve));
    await lab.keepers.stop(1);
    lab.keepers.change[1] = { ...lab.keepers.change[1], peerUrl: `http://127.0.0.1:${(thiefs.address() as AddressInfo).port}` };
    await lab.keepers.start(1);
    const second = lab.keepers.clients[1];
    expect(await until(async () => why(await second.recorded(paymentId(target.key))), (r) => !/cannot be reached/.test(r))).toMatch(/the API did not propose it/);
    expect((await second.state()).seq).toBe(journal.seq);
    thiefs.close();
    thiefs.closeAllConnections();
    await Promise.all([lab.keepers.stop(0), lab.keepers.stop(1)]);
    lab.keepers.change[0] = before;
    lab.keepers.change[1] = {};
    await Promise.all([lab.keepers.start(0), lab.keepers.start(1)]);
    await lab.keepers.ready();
  }, 90_000);

  it("nothing becomes public with another key than the operators approved, even if the contract takes it", async () => {
    // Nobody would count such an entry, and the same root cannot go in twice.
    await lab.chain.send("CanonRegistry", "CanonRegistry", lab.register.contract, "setSigner", [accounts.stranger.address, true]);
    const entries = () => lab.chain.read("CanonRegistry", "CanonRegistry", lab.register.contract, "checkpointCount", []);
    const before = await entries();
    const right = { ...lab.keepers.change[0] };
    await lab.keepers.stop(0);
    lab.keepers.change[0] = { ...right, publisherKey: key(6) };
    await lab.keepers.start(0);
    await lab.keepers.ready();
    const mine = await lab.payOne();
    const { bundle, sealed } = await lab.bundle(mine);
    expect(why(await until(() => lab.keepers.clients[0].respond(bundle, sealed), (a) => a.ok || !/cannot be reached/.test(a.why)))).toBe("recorded");
    await until(() => lab.keepers.heard.some(({ about }) => /publisher's key is not the one/.test(String(about?.why))), Boolean);
    expect(await entries()).toBe(before);
    await lab.keepers.stop(0);
    lab.keepers.change[0] = right;
    await lab.keepers.start(0);
    await until(() => lab.keepers.clients[0].recorded(paymentId(mine.key)), (a) => a.ok && a.register !== null);
  }, 60_000);

  it("it signs nothing before it has the list that its administrator trusts", async () => {
    const { list } = lab;
    const next: OperatorList = { ...list, version: 2, previous: contentHash(listText(list)) };
    const { approval, signatures } = await lab.agree("list", "2", next);
    await lab.keepers.stop(1);
    lab.keepers.change[1] = { ...lab.keepers.change[1], pin: pinOf(next) };
    await lab.keepers.start(1);
    // The first request can still go to the program that was stopped.
    expect(await until(recorded, (r) => !/cannot be reached/.test(r))).toMatch(/which is the one to trust/);
    expect(why(await lab.keepers.clients[0].list({ document: listText(next), approval, signatures }))).toBe("recorded");
    expect(await until(recorded, (r) => r === "recorded")).toBe("recorded");
  }, 60_000);
});

describe.skipIf(!HAS_CLUSTERS)("what an owner of the refund wallet and the API look at first", () => {
  let lab: Lab;
  beforeAll(async () => void (lab = await createLab()), 120_000);
  afterAll(() => lab?.close(), 60_000);
  const chainAt = (rpcUrl: string) => createChain({ ...loadConfig({}).chain, rpcUrl });
  const record = (change: Partial<OnRecord> = {}): OnRecord => ({ keepers: lab.keepers.clients, pin: pinOf(lab.list), chains: [chainAt(lab.chain.rpcUrl), chainAt(lab.chain.rpcUrl.replace("127.0.0.1", "localhost"))], ...change });
  /** One of the two providers, with one answer changed. */
  const lying = (method: string, change: (answer: any) => unknown): ChainContext => {
    const chain = chainAt(lab.chain.rpcUrl.replace("127.0.0.1", "localhost"));
    const real = (chain.client as any)[method];
    return { ...chain, assertChain: () => chain.assertChain(), client: { ...chain.client, [method]: async (ask: unknown) => change(await real(ask)) } as never };
  };
  /** A keeper as it was some time ago. */
  const old = async (client: KeeperClient): Promise<KeeperClient> => {
    const was = await client.state();
    return { ...client, state: async () => was, entries: async (after) => (await client.entries(after)).filter(({ seq }) => seq <= was.seq) };
  };
  const twice = (one: KeeperClient, two: KeeperClient) => ({ keepers: [one, two] as [KeeperClient, KeeperClient] });

  it("a refund is only signed for if both journals and both views of the register show it as the one outcome", async () => {
    const [mine, answered, later] = (await lab.pay(3)) as [Paid, Paid, Paid];
    const [first, second] = lab.keepers.clients;
    const original = async (paid: Paid) => {
      const { payer, asset, vault, amountUnits, transactionHash, logIndex } = await lab.record(paid);
      return { key: paid.key, payer: getAddress(payer), asset: getAddress(asset), vault: getAddress(vault), amountUnits, transactionHash, logIndex };
    };
    const look = async (paid: Paid, change: Partial<OnRecord> = {}, { list = lab.list, wallet = lab.refundWallet, ...other }: { list?: OperatorList; wallet?: Hex; amountUnits?: string } = {}) =>
      assertRefundPublic(record(change), { ...(await original(paid)), ...other }, wallet, list).then(() => "fine", (error: Error) => error.message);
    await lab.respond(answered);
    expect(await look(mine)).toMatch(/no refund on record/);
    expect(await look(answered)).toMatch(/have a response on record/);
    expect(why(await lab.refund(mine))).toBe("recorded");
    await until(() => second.refundReceipt(paymentId(mine.key)), (a) => a.ok && a.register !== null);
    expect(await look(mine)).toMatch(/No finalized block has this refund/);
    await lab.chain.test.mine({ blocks: 3 });
    expect(await look(mine)).toBe("fine");

    const [chain] = record().chains;
    expect(await look(mine, { chains: [chain, chainAt(lab.chain.rpcUrl)] })).toMatch(/two different providers/);
    expect(await look(mine, {}, { amountUnits: "1" })).toMatch(/on record at the keepers is another one/);
    expect(await look(mine, {}, { wallet: accounts.stranger.address })).toMatch(/on record at the keepers is another one/);
    expect(await look(mine, {}, { list: { ...lab.list, version: 2 } })).toMatch(/another list of operators/);
    // One of the two providers says something else.
    expect(await look(mine, { chains: [chain, lying("getTransaction", (t) => ({ ...t, input: t.input.slice(0, 266) }))] })).toMatch(/Nobody can explain entry/);
    expect(await look(mine, { chains: [chain, lying("getContractEvents", (events) => events.map((e: any) => ({ ...e, blockNumber: e.blockNumber - 1n })))] })).toMatch(/different entries/);
    expect(await look(mine, { chains: [chain, lying("getContractEvents", (events) => events.slice(1))] })).toMatch(/cannot be read/);
    expect(await look(mine, { chains: [chain, lying("getBlock", (block) => ({ ...block, number: BigInt(lab.register.since) }))] })).toMatch(/No finalized block/);

    // Keepers that went back, one or both.
    const [one, two] = [await old(first), await old(second)];
    await lab.respond(later);
    await lab.chain.test.mine({ blocks: 3 });
    expect(await look(mine)).toBe("fine");
    expect(await look(mine, twice(first, two))).toMatch(/different histories/);
    expect(await look(mine, twice(second, first))).toMatch(/different histories/);
    expect(await look(mine, twice(one, two))).toMatch(/outcomes that the keepers do not have/);

    expect(why(await lab.freeze())).toBe("recorded");
    await until(() => second.state(), (s) => s.frozen !== null);
    expect(await look(mine)).toMatch(/The keepers were stopped/);
    // An operator who wants them to go on needs two providers that show the same as well.
    expect(await draftReopen(record())).toMatchObject({ step: "reopen", agreed: { statement: { lost: [], ignored: [] } } });
    await expect(draftReopen(record({ chains: [chain, lying("getTransaction", (t) => ({ ...t, input: t.input.slice(0, 266) }))] }))).rejects.toThrow(/two providers show different entries/);
    expect(why(await lab.reopen())).toBe("recorded");
    await until(() => second.state(), (s) => s.frozen === null);
    expect(await look(mine)).toBe("fine");
  }, 120_000);

  it("the API charges nobody unless both keepers are there, go on, agree, and take its key", async () => {
    const [first, second] = lab.keepers.clients;
    const log = { info() {}, warn() {}, error() {} } as never;
    const ready = (change: Partial<ReleaseOptions> = {}) =>
      new Releaser({ keepers: [first, second], pin: pinOf(lab.list), signer: lab.signers.api, confirm: () => Promise.reject(new Error("not asked")), chain: chainAt(lab.chain.rpcUrl), log, hasLegacy: async () => false, ...change }).ready().then(() => "ready", (error: Error) => error.message);
    const says = (client: KeeperClient, change: object): KeeperClient => ({ ...client, state: async () => ({ ...(await client.state()), ...change }) });
    expect(await ready()).toBe("ready");
    expect(await ready(twice(second, first))).toMatch(/do not have the same history/);
    for (const change of [{ deployment: "another" }, { epoch: 99 }, { listHash: contentHash("x") }, { seq: 9_999 }, { head: contentHash("x") }]) expect(await ready(twice(first, says(second, change))), JSON.stringify(change)).toMatch(/do not have the same history/);
    for (const at of [0, 1]) expect(await ready({ keepers: [first, second].map((k, i) => (i === at ? says(k, { frozen: "a test" }) : k)) as [KeeperClient, KeeperClient] })).toMatch(/keepers were stopped/);
    expect(await ready(twice(first, says(second, { waits: "it waits for a list" })))).toMatch(/it waits for a list/);
    expect(await ready(twice(first, keeperClient("http://127.0.0.1:1")))).toMatch(/cannot be reached/);
    expect(await ready({ signer: thief() })).toMatch(/did not approve this API's key/);
    expect(await ready({ pin: { version: 1, hash: contentHash("x") } })).toMatch(/another list of operators/);
    expect(await ready({ hasLegacy: async () => true })).toMatch(/have not approved an archive/);

    // What is on record and cannot be read is for people to look at, and never a reason to make another one.
    const paid = await lab.payOne();
    await lab.respond(paid);
    const { payer, transactionHash } = await lab.record(paid);
    const recorded = (keepers: [KeeperClient, KeeperClient], secret = paid.secret) => new Releaser({ keepers, pin: pinOf(lab.list), signer: lab.signers.api, confirm: () => Promise.reject(new Error("not asked")), chain: chainAt(lab.chain.rpcUrl), log, hasLegacy: async () => false }).recorded(paid.key, secret);
    expect(JSON.parse((await recorded([first, second])) as string).attestation.paymentTransactionHash).toBe(transactionHash);
    await expect(recorded([first, second], randomNonce() as Hex)).rejects.toThrow(/cannot be read/);
    const other = await sealText("{}", paid.secret, paymentId(paid.key));
    await expect(recorded([{ ...first, text: async () => other }, second])).rejects.toThrow(/cannot be read/);
    expect(payer).toBe(accounts.payer.address.toLowerCase());
  }, 60_000);
});

describe.skipIf(!HAS_CLUSTERS)("the keepers' records go back", () => {
  let lab: Lab;
  let n = 0;
  beforeAll(async () => void (lab = await createLab()), 120_000);
  afterAll(() => lab?.close(), 60_000);
  /** A response after the backup, and then the backup. */
  const goBack = async (which: readonly (0 | 1)[]) => {
    const [before, after] = (await lab.pay(2)) as [Paid, Paid];
    const old = await lab.respond(before);
    const file = `k${n++}`;
    await Promise.all([lab.keepers.backup(0, `${file}a`), lab.keepers.backup(1, `${file}b`)]);
    const lost = await lab.respond(after);
    for (const i of which) await lab.keepers.restore(i, `${file}${"ab"[i]}`);
    await Promise.all(which.map((i) => lab.keepers.start(i)));
    // A keeper listens before it has read its own records, and answers nothing about them until then.
    await until(() => Promise.all(which.map((i) => lab.keepers.clients[i].state().catch(() => null))), (states) => states.every(Boolean));
    return { before, old, after, lost };
  };

  it.each([["the first keeper", [0]], ["the second keeper", [1]]] as const)("%s only: it takes over from the other what it lost", async (_, which) => {
    const { after, lost } = await goBack(which);
    await lab.keepers.ready();
    expect(why(await lab.refund(after))).toMatch(/response is on record/);
    expect(await lab.released(after, lost.envelope)).toEqual(lost.response);
    expect(await lab.check((await lab.respond(await lab.payOne())).response)).toMatchObject({ status: "valid" });
    expect((await lab.keepers.clients[0].state()).frozen).toBeNull();
  }, 60_000);

  it("a running keeper sees that its own records went back, and stops for good", async () => {
    const { backup, running, server, names } = lab.keepers;
    await backup(1, "running");
    await lab.respond(await lab.payOne());
    await server.restoreDump("running", names[1]);
    await until(() => lab.keepers.heard.some(({ level, about }) => level === "error" && /went back|were changed/.test(String(about?.why))), Boolean);
    const paid = await lab.payOne();
    const made = await lab.bundle(paid);
    await lab.keepers.clients[0].respond(made.bundle, made.sealed);
    expect((await lab.keepers.clients[1].recorded(paymentId(paid.key))).ok).toBe(false);
    expect(running[1]).not.toBeNull();
    await lab.keepers.stop(1);
    await lab.keepers.start(1);
    await lab.keepers.ready();
  }, 60_000);

  it("a running keeper sees that its own records were changed, although there are as many as before", async () => {
    const paid = await lab.payOne();
    await lab.respond(paid);
    const { head } = await lab.keepers.clients[1].state();
    // Only somebody with the database owner's login can do that.
    await lab.keepers.sql(1, "UPDATE canon_keeper.state SET head = $1", [contentHash("x")]);
    expect(why(await lab.keepers.clients[1].recorded(paymentId(paid.key)))).toMatch(/were changed/);
    // It stays stopped, even if everything looks right again. Only a new start reads all of it.
    await lab.keepers.sql(1, "UPDATE canon_keeper.state SET head = $1", [head]);
    expect(why(await lab.keepers.clients[1].recorded(paymentId(paid.key)))).toMatch(/were changed/);
    await lab.keepers.stop(1);
    await lab.keepers.start(1);
    await lab.keepers.ready();
    expect(why(await lab.keepers.clients[1].recorded(paymentId(paid.key)))).toBe("recorded");
  }, 60_000);

  it("both of them: the public register shows what was lost, and nothing is decided until people agreed about all of it", async () => {
    const { before, old, after, lost } = await goBack([0, 1]);
    const other = await lab.payOne();
    // The very refund that must not be.
    expect(why(await lab.refund(after))).not.toBe("recorded");
    await until(() => Promise.all(lab.keepers.clients.map((c) => c.state())), ([a, b]) => a!.frozen !== null && b!.frozen !== null);
    const made = await lab.bundle(other);
    expect(why(await lab.keepers.clients[0].respond(made.bundle, made.sealed))).toMatch(/stopped/);
    // What the payer has is still good, for everyone who looks.
    expect(await lab.check(lost.response)).toMatchObject({ status: "valid" });

    expect(why(await lab.reopen((s) => ({ ...s, lost: [] })))).not.toBe("recorded");
    expect(why(await lab.reopen())).toBe("recorded");
    expect(why(await lab.refund(after))).not.toBe("recorded");
    const again = await lab.bundle(after);
    expect(why(await lab.keepers.clients[0].respond(again.bundle, again.sealed))).not.toBe("recorded");
    expect(await lab.released(before, old.envelope)).toMatchObject({ attestation: old.envelope.attestation });
    expect(await lab.check((await lab.respond(other)).response)).toMatchObject({ status: "valid" });
    // Two ways to go on from here: only one of them can be.
    await lab.freeze();
    expect((await Promise.all([lab.reopen(), lab.reopen()])).filter((a) => a.ok)).toHaveLength(1);
  }, 90_000);

  it("neither keeper starts a new history while the other cannot be asked", async () => {
    const paid = await lab.payOne();
    const [ahead, agreed] = [await lab.bundle(paid), await lab.agree("record", paid.key, await lab.record(paid))];
    await lab.keepers.stop(1);
    await lab.keepers.stop(0);
    await lab.keepers.start(0);
    const count = async () => (await lab.keepers.sql(0, "SELECT count(*)::int AS n FROM canon_keeper.entries"))[0]!.n;
    const had = await count();
    expect(why(await lab.keepers.clients[0].respond(ahead.bundle, ahead.sealed))).not.toBe("recorded");
    expect(why(await lab.keepers.clients[0].refund(agreed))).not.toBe("recorded");
    expect(await count()).toBe(had);
    await lab.keepers.start(1);
    await lab.keepers.ready();
    expect(why(await lab.refund(paid))).toBe("recorded");
  }, 60_000);
});

describe.skipIf(!HAS_CLUSTERS)("servers stop at any moment", () => {
  let lab: Lab;
  beforeAll(async () => void (lab = await createLab()), 120_000);
  afterAll(() => lab?.close(), 60_000);

  it("no receipt that anyone got is lost, and no payment gets a second outcome", async () => {
    const paid = await lab.pay(300);
    const [first, second] = lab.keepers.clients;
    const got: { payment: Hex; kind: string; head: string }[] = [];
    const end = Date.now() + 240_000;
    let answered = 0;
    const queue = [...paid.entries()];
    const work = async () => {
      for (let next = queue.shift(); next; next = queue.shift()) {
        const [i, one] = next;
        const payment = paymentId(one.key);
        let last = "";
        // Until it has an answer, as a real client would. Half of them also ask for the other outcome.
        for (let tries = 0; ; tries++) {
          if (Date.now() > end) throw new Error(`payment ${i} got no answer: ${last}`);
          const answer = await (async () => {
            if ((i + tries) % 2) return lab.refund(one);
            const { bundle, sealed } = await lab.bundle(one);
            return first.respond(bundle, sealed);
          })().catch(() => null);
          if (answer?.ok) {
            answered++;
            const receipt = "receipt" in answer ? (answer as { receipt: { head: string } }).receipt : null;
            if (receipt) got.push({ payment, kind: "response", head: receipt.head });
            break;
          }
          last = answer ? why(answer) : "no answer";
          if (/(response|refund) is on record/.test(last)) break;
          await new Promise((resolve) => setTimeout(resolve, 25));
        }
      }
    };
    const crashes = (async () => {
      for (let i = 0; i < 6; i++) {
        // In the middle of the work, each time.
        const before = answered;
        await until(() => answered >= before + 20, Boolean, 60_000);
        await lab.keepers.server.kill();
        await lab.keepers.server.start();
        // And one of the programs.
        await lab.keepers.stop((i % 2) as 0 | 1);
        await lab.keepers.start((i % 2) as 0 | 1);
      }
    })();
    await Promise.all([crashes, ...Array.from({ length: 12 }, work)]);
    await lab.keepers.ready();
    const pin = pinOf(lab.list);
    const [a, b] = await until(async () => Promise.all([readJournal(first, pin), readJournal(second, pin)]), ([x, y]) => x.journal.head === y.journal.head);
    expect(a!.journal.frozen).toBeNull();
    expect(b!.journal.outcomes).toBe(a!.journal.outcomes);
    expect(got.length).toBeGreaterThan(20);
    for (const { payment, head } of got) expect(a!.journal.known.get(payment)?.response?.entry.head).toBe(head);
    for (const one of paid) {
      const known = a!.journal.known.get(paymentId(one.key));
      expect(Number(!!known?.response) + Number(!!known?.refund), one.key).toBe(1);
    }
    // All of it becomes public, each once.
    const all = await until(async () => (await readRegister(lab.client, a!.journal.rules, { toBlock: await lab.chain.test.getBlockNumber({ cacheTime: 0 }) })).entries.flatMap(({ outcomes }) => outcomes), (o) => o.length >= paid.length, 60_000);
    expect(new Set(all.map(({ tag }) => tag)).size).toBe(paid.length);
    expect(all).toHaveLength(paid.length);
  }, 400_000);
});
