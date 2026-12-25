// The keepers and the public register against whoever stole keys, forges messages, replays them, or brings back old records.
// All keys are software keys, the chain is a local one, and the register is an unchanged CanonRegistry on it. So nothing here
// shows that production is protected: see M11 in docs/READINESS.md.
import { type Bundle, type KeeperAnswer, type Release, ZERO_HASH, canonicalJson, contentHash, paymentId, randomNonce, readRegister, recoverResponse, sealText, tagOf, journalTypedData } from "@canon/core";
import type { Hex, LocalAccount } from "viem";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { accounts } from "../harness.js";
import { HAS_CLUSTERS } from "./cluster.js";
import { ENDPOINT, type Lab, PRICE, type Paid, createLab } from "./lab.js";
import { checkerKey, keys, seconds } from "./operators.js";
import { until } from "./world.js";

const why = (answer: KeeperAnswer<object>) => (answer.ok ? "recorded" : answer.why);
/** Another value of the same kind. */
const other = (value: unknown): unknown => (typeof value === "number" ? value + 1 : typeof value === "string" && /^0x[0-9a-f]+$/.test(value) ? `${value.slice(0, -1)}${value.endsWith("0") ? "1" : "0"}` : `${String(value)}x`);

describe.skipIf(!HAS_CLUSTERS)("the keepers", () => {
  let lab: Lab;
  beforeAll(async () => void (lab = await createLab()), 120_000);
  afterAll(() => lab?.close(), 60_000);
  const [first, second] = [() => lab.keepers.clients[0], () => lab.keepers.clients[1]];

  it("record a response once, and the payer can check it and read it without the API", async () => {
    const paid = await lab.payOne();
    const { response, bundle, sealed, envelope } = await lab.respond(paid);
    expect(await lab.check(response)).toMatchObject({ status: "valid", expired: false, payment: { amount: PRICE, transaction: paid.transaction } });
    expect(await lab.check(response, { payer: accounts.payer.address, endpoint: ENDPOINT })).toMatchObject({ status: "valid" });
    expect(await lab.check(response, { payer: accounts.stranger.address })).toMatchObject({ status: "invalid", reason: "somebody else paid for it" });
    expect(await lab.check(response, { endpoint: "/v1/quote" })).toMatchObject({ status: "invalid" });
    // Without a connection to the chain nobody is told that it is valid.
    expect(await lab.check(response, { client: null })).toEqual({ status: "payment not verified", reason: "there is no connection to the chain" });
    // It is genuine for ever, and too old to act on after a while.
    expect(await lab.check(response, { now: new Date(Date.now() + 3_600_000) })).toMatchObject({ status: "valid", expired: true });

    // The same again, or another one: what is on record comes back.
    const again = await first().respond(bundle, sealed);
    const another = await lab.bundle(paid);
    for (const answer of [again, await first().respond(another.bundle, another.sealed)]) expect(answer).toMatchObject({ ok: true, bundle, receipt: response.release.receipt });

    const recovered = await recoverResponse(second(), { key: paid.key, secret: paid.secret }, first());
    expect(recovered).toEqual(response);
    expect(recovered).toMatchObject(envelope);
    await expect(recoverResponse(first(), { key: paid.key, secret: randomNonce() as Hex }, second())).rejects.toThrow();
  }, 60_000);

  it("a client refuses a response of which anything was changed, left out, or taken from another one", async () => {
    const [one, two] = (await lab.pay(2)) as [Paid, Paid];
    const { response } = await lab.respond(one);
    const { response: theirs } = await lab.respond(two);
    expect(await lab.check(response)).toMatchObject({ status: "valid" });
    let tried = 0;
    /** Every single value in it, however deep. */
    const each = async (value: any, path: (string | number)[]): Promise<void> => {
      if (value !== null && typeof value === "object") {
        for (const name of Object.keys(value)) await each(value[name], [...path, name]);
        return;
      }
      if (typeof value === "boolean" || value === null) return;
      const changed = structuredClone(response) as any;
      const last = path.at(-1) as string;
      path.slice(0, -1).reduce((at, name) => at[name], changed)[last] = other(value);
      tried++;
      expect(await lab.check(changed), path.join(".")).not.toMatchObject({ status: "valid" });
    };
    await each(response.release, ["release"]);
    await each(response.attestation, ["attestation"]);
    await each(response.data, ["data"]);
    expect(tried).toBeGreaterThan(45);

    const { release, ...bare } = response;
    const mixes: Record<string, unknown> = {
      "nothing from the keepers": bare, "another one's release": { ...bare, release: theirs.release }, "another one's register entry": { ...bare, release: { ...release, register: theirs.release.register } },
      "one keeper twice": { ...bare, release: { ...release, signatures: [release.signatures[0], release.signatures[0]] } }, "the keepers the wrong way round": { ...bare, release: { ...release, signatures: [...release.signatures].reverse() } },
      "one keeper": { ...bare, release: { ...release, signatures: [release.signatures[0]] } }, "another one's receipt": { ...bare, release: { ...release, receipt: theirs.release.receipt, signatures: theirs.release.signatures } },
      "called free": { ...bare, attestation: { ...bare.attestation, paymentTransactionHash: null, paymentAuthorizationNonce: null } }, "of the first format": { ...response, schemaVersion: "canon/2" }, "with more in it": { ...response, more: 1 },
    };
    for (const [name, mixed] of Object.entries(mixes)) expect(await lab.check(mixed), name).toMatchObject({ status: "invalid" });
  }, 90_000);

  it("the first keeper refuses a proposal or a confirmation with any other value than was signed", async () => {
    const paid = await lab.payOne();
    const { bundle, sealed } = await lab.bundle(paid);
    const tries: Bundle[] = [];
    for (const part of ["proposal", "confirmation"] as const) for (const [name, value] of Object.entries(bundle[part])) tries.push({ ...bundle, [part]: { ...bundle[part], [name]: other(value) } });
    for (const part of ["key", "apiSignature", "checkerSignature"] as const) tries.push({ ...bundle, [part]: other(bundle[part]) as Hex });
    tries.push({ ...bundle, proposal: { ...bundle.proposal, more: 1 } as never });
    for (const changed of tries) expect(why(await first().respond(changed, sealed))).not.toBe("recorded");
    expect(tries).toHaveLength(20);
    // Signed for other uses, by other people, for other places and at other times.
    const wrong: Record<string, Parameters<Lab["bundle"]>[1]> = {
      "the checker's key for the API": { by: { ...lab.signers, api: checkerKey } }, "the API's key for the checker": { by: { ...lab.signers, checker: accounts.oracle } }, "an operator's key": { by: { ...lab.signers, checker: keys.alice as LocalAccount } },
      "another epoch": { change: { epoch: 2 } }, "a history that never was": { change: { head: contentHash("x") } }, "a place that is not there yet": { change: { seq: 9999 } }, expired: { change: { issuedAt: seconds() - 400, expiresAt: seconds() - 100 } },
      "from the future": { change: { issuedAt: seconds() + 400, expiresAt: seconds() + 700 } }, "good for too long": { change: { expiresAt: seconds() + 5000 } }, "another endpoint, with another price": { change: { endpoint: "/v1/normalize" } }, "another payment": { change: { payment: contentHash("x") } },
      "confirmed for another payment": { confirm: { payment: contentHash("x") } }, "confirmed another content": { confirm: { content: contentHash("x") } }, "confirmed another proposal": { confirm: { proposal: contentHash("x") } },
    };
    for (const [name, how] of Object.entries(wrong)) {
      const made = await lab.bundle(paid, how);
      expect(why(await first().respond(made.bundle, made.sealed)), name).not.toBe("recorded");
    }
    for (const place of [{ deployment: "another", chainId: 4663 }, { ...lab.place, chainId: 1 }] as Lab["place"][]) {
      const apiSignature = (await lab.sign("Proposal", bundle.proposal, lab.signers.api, place)) as Hex;
      expect(why(await first().respond({ ...bundle, apiSignature }, sealed))).toMatch(/API did not propose/);
    }
    // A signature under a proposal is none under a receipt, and so on.
    const asReceipt = await accounts.oracle.signTypedData({ ...journalTypedData("Proposal", lab.place, bundle.proposal), domain: { name: "CANON", version: "3", chainId: 4663 } } as never);
    expect(why(await first().respond({ ...bundle, apiSignature: asReceipt }, sealed))).toMatch(/API did not propose/);
    expect(why(await first().respond(bundle, `${sealed}AAAA`))).toMatch(/another text/);
    expect(why(await second().respond(bundle, sealed))).toMatch(/first keeper decides/);
    expect(why(await first().recorded(paymentId(paid.key)))).toMatch(/no response/);
    expect(why(await first().respond(bundle, sealed))).toBe("recorded");
  }, 90_000);

  it("the API and the checker together cannot sell what was not paid for, or not for its price, or not to CANON", async () => {
    const real = await lab.payOne();
    const never = { ...(await lab.authorize()), transaction: real.transaction } as Paid;
    const cases: [string, Paid, RegExp][] = [
      ["never paid", never, /does not show this payment/],
      ["one unit instead of the price", await lab.payOne({ units: 1n }), /not a price/],
      ["the price of a cheaper endpoint is not this one's", await lab.payOne({ units: PRICE - 1n }), /not a price/],
      ["paid to the attacker", await lab.payOne({ to: accounts.stranger.address }), /not a vault/],
      ["the payment of another payer", { ...real, key: real.key.replace(accounts.payer.address.toLowerCase(), accounts.stranger.address.toLowerCase()) }, /does not show this payment/],
    ];
    for (const [name, paid, reason] of cases) {
      const { bundle, sealed, envelope } = await lab.bundle(paid);
      expect(why(await first().respond(bundle, sealed)), name).toMatch(reason);
      // Even with both keepers and the publisher, the payer's own look at the chain refuses it.
      const receipt = { seq: 9999, head: contentHash("x"), epoch: 1, kind: "response", payment: bundle.proposal.payment, body: contentHash(canonicalJson(bundle)) };
      const signatures = (await Promise.all(lab.signers.keepers.map((keeper) => lab.sign("Receipt", receipt, keeper)))) as [Hex, Hex];
      const release: Release = { bundle, receipt, signatures, register: { id: 1, transaction: real.transaction } };
      expect((await lab.check({ ...envelope, release })).status, name).not.toBe("valid");
    }
    // A discount that two operators approved is a price.
    expect(await lab.check((await lab.respond(await lab.payOne({ units: 1400n }))).response)).toMatchObject({ status: "valid" });
  }, 90_000);

  it("a refund takes two operators who signed exactly this, and then no response can be recorded", async () => {
    const paid = await lab.payOne();
    const statement = await lab.record(paid);
    const agreed = await lab.agree("record", paid.key, statement);
    for (const [name, value] of Object.entries(agreed.approval)) expect(why(await first().refund({ ...agreed, approval: { ...agreed.approval, [name]: other(value) } })), `approval.${name}`).not.toBe("recorded");
    for (const [name, value] of Object.entries(statement)) {
      // Changed after it was signed, and signed with that change.
      const changed = { ...statement, [name]: other(value) };
      expect(why(await first().refund({ ...agreed, statement: changed })), name).not.toBe("recorded");
      if (name !== "logIndex") expect(why(await first().refund(await lab.agree("record", paid.key, changed))), name).not.toBe("recorded");
    }
    const others: Record<string, Parameters<Lab["agree"]>[3]> = {
      "one person": { by: ["alice"] }, "three persons": { by: ["alice", "bob", "carol"] }, "somebody else": { by: ["alice", "mallory"] }, "for another act": { change: { action: "refund" } }, "of another list": { change: { listVersion: 2 } },
      expired: { change: { issuedAt: seconds() - 3000, expiresAt: seconds() - 10 } }, "good for too long": { change: { expiresAt: seconds() + 5000 } }, "another history": { change: { head: contentHash("x") } }, "another deployment": { change: { deployment: "another" } }, "another chain": { change: { chainId: 1 } },
    };
    for (const [name, how] of Object.entries(others)) expect(why(await first().refund(await lab.agree("record", paid.key, statement, how))), name).not.toBe("recorded");
    const twice = { ...agreed, signatures: { alice: agreed.signatures.alice as Hex, bob: agreed.signatures.alice as Hex } };
    expect(why(await first().refund(twice))).toMatch(/signature of bob/);
    expect(why(await second().refund(agreed))).toMatch(/first keeper/);

    expect(why(await first().refund(agreed))).toBe("recorded");
    expect(why(await first().refund(agreed))).toBe("recorded"); // The same again changes nothing.
    expect(why(await lab.refund(paid))).toMatch(/another refund/);
    const { bundle, sealed } = await lab.bundle(paid);
    expect(why(await first().respond(bundle, sealed))).toMatch(/refund is on record/);
    const receipt = await until(() => first().refundReceipt(paymentId(paid.key)), (a) => a.ok && a.register !== null);
    const other2 = await second().refundReceipt(paymentId(paid.key));
    expect(receipt.ok && other2.ok && other2.receipt).toEqual(receipt.ok && receipt.receipt);

    // The other way round.
    const answered = await lab.payOne();
    await lab.respond(answered);
    expect(why(await lab.refund(answered))).toMatch(/response is on record/);
  }, 120_000);

  it("a refund needs a finalized payment, as it was made", async () => {
    const fresh = await lab.payOne({ final: false });
    expect(why(await lab.refund(fresh))).toMatch(/no finalized block/);
    await lab.chain.test.mine({ blocks: 3 });
    expect(why(await lab.refund(fresh))).toBe("recorded");
    // Another amount than was agreed came in: that goes back.
    const odd = await lab.payOne({ units: 77n });
    expect(why(await lab.refund(odd, {}, { amountUnits: "2000" }))).toMatch(/another payment/);
    expect(why(await lab.refund(odd))).toBe("recorded");
  }, 60_000);

  it("a response that cannot be read can be refunded, once the payer shows it, and only then", async () => {
    const [bad, good, wrongText] = (await lab.pay(3)) as [Paid, Paid, Paid];
    const show = ({ key, binding, secret }: Paid) => ({ key, binding, secret });
    // The API and the checker sealed it for somebody else.
    const sealed = await sealText("{}", randomNonce() as Hex, paymentId(bad.key));
    await lab.respond(bad, { sealed });
    await lab.respond(wrongText, { text: "{}" });
    await lab.respond(good);
    for (const paid of [bad, wrongText]) {
      expect(why(await lab.refund(paid))).toMatch(/response is on record/);
      expect(why(await first().unreadable({ ...show(paid), secret: randomNonce() as Hex }))).toMatch(/can be read/);
      expect(why(await first().unreadable({ ...show(paid), secret: good.secret }))).toMatch(/can be read/);
      expect(why(await first().unreadable({ ...show(paid), binding: { ...paid.binding, epoch: "2" } }))).toMatch(/can be read/);
      expect(why(await first().unreadable(show(paid)))).toBe("recorded");
      expect(why(await first().recorded(paymentId(paid.key)))).toMatch(/cannot be read/);
      expect(why(await lab.refund(paid))).toBe("recorded");
      const { bundle, sealed: readable } = await lab.bundle(paid);
      expect(why(await first().respond(bundle, readable))).not.toBe("recorded");
    }
    expect(why(await first().unreadable(show(good)))).toMatch(/can be read/);
    expect(why(await first().unreadable(show(await lab.payOne())))).toMatch(/no response on record/);
  }, 90_000);

  it("one login to a keeper's database can change nothing that is there, and add no second outcome", async () => {
    const paid = await lab.payOne();
    await lab.respond(paid);
    let [last] = await lab.keepers.sql(0, "SELECT * FROM canon_keeper.entries ORDER BY seq DESC LIMIT 1");
    const direct = ["UPDATE canon_keeper.state SET frozen = NULL", "DELETE FROM canon_keeper.entries", "TRUNCATE canon_keeper.entries", "UPDATE canon_keeper.texts SET sealed = ''", "INSERT INTO canon_keeper.entries VALUES (99, 'x', 1, 'refund', 'x', 'x', 'x')", "SELECT * FROM canon_keeper.entries", "DROP SCHEMA canon_keeper CASCADE", "SELECT canon_keeper._has('x', 'refund')", "ALTER TABLE canon_keeper.entries DISABLE TRIGGER ALL"];
    for (const text of direct) await expect(lab.keepers.sql(0, text, [], "service"), text).rejects.toThrow(/permission denied|must be owner/);
    // Not even the owner of the database can do it by mistake.
    for (const text of ["DELETE FROM canon_keeper.entries", "UPDATE canon_keeper.entries SET body = ''", "TRUNCATE canon_keeper.texts"]) await expect(lab.keepers.sql(0, text), text).rejects.toThrow(/never changed or removed/);
    const append = async (kind: string, payment: string, body = "{}", more: { seq?: number; head?: string; epoch?: number; request?: string; text?: string | null; expires?: number | null; seen?: [number, string] } = {}) => {
      const [seq, epoch, request] = [more.seq ?? Number(last!.seq) + 1, more.epoch ?? 1, more.request ?? `x${Math.random()}`];
      const head = more.head ?? contentHash([last!.head, seq, epoch, kind, payment, request, body].join("\n"));
      return (await lab.keepers.sql(0, "SELECT canon_keeper.append($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11) AS r", [seq, head, epoch, kind, payment, request, body, more.seen?.[0] ?? null, more.seen?.[1] ?? null, more.text ?? null, more.expires ?? null], "service"))[0]!.r;
    };
    const payment = paymentId(paid.key);
    expect(await append("refund", payment)).toBe("other outcome");
    expect(await append("response", payment, "{}", { text: "x" })).toBe("other outcome");
    expect(await append("response", contentHash("new"))).toBe("other outcome"); // Without its text nobody could ever read it.
    expect(await append("unreadable", contentHash("new"))).toBe("other outcome");
    expect(await append("reopen", "")).toBe("not frozen");
    expect(await append("archive", "", contentHash("none"))).toBe("refused");
    expect(await append("refund", "")).toBe("refused");
    expect(await append("refund", contentHash("new"), "{}", { seq: 1 })).toBe("moved");
    expect(await append("refund", contentHash("new"), "{}", { epoch: 2 })).toBe("moved");
    expect(await append("refund", contentHash("new"), "{}", { head: ZERO_HASH })).toBe("another history");
    expect(await append("refund", contentHash("new"), "{}", { expires: seconds() - 1 })).toBe("expired");
    expect(await append("refund", contentHash("new"), "{}", { seen: [1, ZERO_HASH] })).toBe("another history");
    expect(await append("refund", contentHash("new"), "{}", { request: last!.request })).toBe("used");
    // A false entry gets in, and is worth nothing: the keeper stops, because nobody signed it.
    expect(await append("refund", contentHash("new"))).toBe("ok");
    await expect(until(() => first().recorded(payment).then(why), (w) => /entry \d+/.test(w))).resolves.toMatch(/it (is about something else|cannot be read)/);
    await expect(first().state()).rejects.toThrow();
    expect(why(await first().refund(await lab.agree("record", paid.key, await lab.record(paid, { epoch: 1 }).catch(() => ({}) as never), { at: { seq: 0, head: ZERO_HASH } })))).not.toBe("recorded");
    // Once stopped, its table takes nothing either. And what the checker has compared never goes back.
    const next = async () => ([last] = await lab.keepers.sql(0, "SELECT * FROM canon_keeper.entries ORDER BY seq DESC LIMIT 1"));
    await next();
    expect(await append("freeze", "", '{"reason":"a test"}')).toBe("ok");
    await next();
    expect(await append("refund", contentHash("newer"))).toBe("frozen");
    expect(await append("response", contentHash("newer"), "{}", { text: "x" })).toBe("frozen");
    const compared = async (seq: number, head: string) => (await lab.keepers.sql(0, "SELECT canon_keeper.compared($1, $2) AS r", [seq, head], "service"))[0]!.r;
    const [start] = await lab.keepers.sql(0, "SELECT * FROM canon_keeper.entries WHERE seq = 1");
    expect(await compared(Number(last!.seq), ZERO_HASH)).toBe(false);
    expect(await compared(Number(last!.seq), last!.head)).toBe(true);
    expect(await compared(1, start!.head)).toBe(false);
  }, 90_000);
});

describe.skipIf(!HAS_CLUSTERS)("the keepers under load", () => {
  let lab: Lab;
  beforeAll(async () => void (lab = await createLab()), 120_000);
  afterAll(() => lab?.close(), 60_000);

  it("1,000 payments, each with a response and a refund at the same moment: always exactly one outcome", async () => {
    const rounds = 1_000;
    const paid = await lab.pay(rounds);
    const [first, second] = lab.keepers.clients;
    // Both of each pair are signed before either is sent.
    const pairs = await Promise.all(paid.map(async (one) => ({ one, made: await lab.bundle(one), agreed: await lab.agree("record", one.key, await lab.record(one)) })));
    const won = { response: 0, refund: 0 };
    const race = async ({ one, made, agreed }: (typeof pairs)[number], i: number) => {
      const respond = () => first.respond(made.bundle, made.sealed);
      // Looking at the chain takes a response a while, so without a head start for it a refund would always win.
      const refund = () => new Promise((resolve) => setTimeout(resolve, (i * 37) % 200)).then(() => first.refund(agreed));
      const answers = i % 2 ? await Promise.all([respond(), refund(), respond()]).then(([a, b]) => [a, b] as const) : await Promise.all([refund(), respond()]).then(([b, a]) => [a, b] as const);
      expect(answers.filter((a) => a.ok), `round ${i}: ${answers.map(why)}`).toHaveLength(1);
      won[answers[0].ok ? "response" : "refund"]++;
      return { one, kind: answers[0].ok ? "response" : "refund" };
    };
    const outcomes = [];
    for (let i = 0; i < rounds; i += 25) outcomes.push(...(await Promise.all(pairs.slice(i, i + 25).map((pair, n) => race(pair, i + n)))));
    expect(won.response + won.refund).toBe(rounds);
    expect(Math.min(won.response, won.refund)).toBeGreaterThan(0); // Otherwise it was no race.
    const rows = await lab.keepers.sql(0, "SELECT payment, count(*)::int AS n FROM canon_keeper.entries WHERE kind IN ('response', 'refund') GROUP BY payment");
    expect(rows).toHaveLength(rounds);
    expect(rows.every(({ n }) => n === 1)).toBe(true);
    // Both keepers have the same, nobody stopped, and all of it becomes public, once.
    const state = await until(async () => [await first.state(), await second.state()] as const, ([a, b]) => a.head === b.head, 60_000);
    expect(state[0]).toMatchObject({ frozen: null, outcomes: state[1].outcomes });
    const { rules } = lab.keepers.running[0]!.keeper.journal;
    const all = await until(async () => (await readRegister(lab.client, rules, { toBlock: await lab.chain.test.getBlockNumber({ cacheTime: 0 }) })).entries, (entries) => entries.flatMap(({ outcomes }) => outcomes).length >= rounds, 120_000);
    const tags = all.flatMap(({ kind, outcomes }) => outcomes.map(({ tag }) => `${tag} ${kind}`));
    expect(new Set(tags).size).toBe(rounds);
    for (const { one, kind } of outcomes) expect(tags).toContain(`${tagOf(lab.place.deployment, paymentId(one.key))} ${kind}`);
  }, 600_000);
});
