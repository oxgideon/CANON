// From one signature to four: what was sent before there were keepers, and what somebody with the old key can still do with it.
import { execFile } from "node:child_process";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type * as core from "@canon/core";
import { type CanonicalEnvelope, LEGACY_VERSION, attestationTypedData, contentHash, createCanonPayment, hashPayload, paymentId, randomNonce, verifyArchived, verifyCanonicalEnvelope, verifyPaidResponse } from "@canon/core";
import type { Hex } from "viem";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import { makeArchive } from "../../src/journal.js";
import type { Payment } from "../attacks/client.js";
import { type Api, USDG, accounts, key } from "../harness.js";
import { spawnCli } from "./cli.js";
import { HAS_CLUSTERS } from "./cluster.js";
import { createIntruder } from "./intruder.js";
import { FREE_KEY, type Keepers, createKeepers, deployRegister } from "./keepers.js";
import { change, operatorEnv, pinText } from "./operators.js";
import { type World, createWorld, until } from "./world.js";

/** While this is on, the API and the checker work with the format from before there were keepers. */
const past = vi.hoisted(() => ({ on: false }));
vi.mock("@canon/core", async (original) => {
  const real = await original<typeof core>();
  return {
    ...real,
    signEnvelope: async (...[payload, input, account]: Parameters<typeof core.signEnvelope>) => {
      const now = await real.signEnvelope(payload, input, account);
      return past.on ? before(real, now, account) : now;
    },
    checkAttestation: (...[envelope, signer, options, format]: Parameters<typeof core.checkAttestation>) => real.checkAttestation(envelope, signer, options, format ?? (past.on ? real.LEGACY_FORMAT : undefined)),
  };
});
async function before(real: typeof core, { attestation: { signature: _, ...unsigned }, ...payload }: CanonicalEnvelope, account = accounts.oracle as Parameters<typeof core.signEnvelope>[2]): Promise<CanonicalEnvelope> {
  const old = { ...payload, schemaVersion: real.LEGACY_VERSION } as unknown as typeof payload;
  const attestation = { ...unsigned, payloadHash: real.hashPayload(old) };
  const signature = await account.signTypedData(real.attestationTypedData(payload.endpoint, attestation, { name: "CANON", version: "2", chainId: attestation.chainId }) as never);
  return { ...old, attestation: { ...attestation, signature } };
}
/** Another response, by somebody who has the old key. */
async function forge(genuine: CanonicalEnvelope, change: object = {}): Promise<CanonicalEnvelope> {
  const { attestation: { signature: _, ...unsigned }, ...payload } = genuine;
  const attestation = { ...unsigned, nonce: randomNonce(), payloadHash: hashPayload(payload), ...change };
  return { ...payload, attestation: { ...attestation, signature: await accounts.oracle.signTypedData(attestationTypedData(payload.endpoint, attestation, { name: "CANON", version: "2", chainId: 4663 }) as never) } };
}

describe.skipIf(!HAS_CLUSTERS)("the changeover to keepers", () => {
  let world: World;
  let api: Api;
  let folder: string;
  let keepers: Keepers | null = null;
  beforeAll(async () => {
    past.on = true;
    world = await createWorld();
    folder = mkdtempSync(join(tmpdir(), "canon-changeover-"));
    api = await world.start();
  }, 120_000);
  afterAll(async () => {
    past.on = false;
    await keepers?.close();
    await world?.close();
    if (folder) rmSync(folder, { recursive: true, force: true });
  }, 60_000);

  it("keeps every old record as it is, sells nothing until all of them are archived, and gives an old signature no worth", async () => {
    const served = async (): Promise<{ p: Payment; text: string; body: CanonicalEnvelope }> => {
      const p = await world.pay(api);
      const answer = await world.ask(api, p);
      expect(answer.status, answer.text).toBe(200);
      return { p, text: answer.text, body: answer.body };
    };
    const [one, two] = [await served(), await served()];
    expect(one.body.schemaVersion).toBe(LEGACY_VERSION);
    const status = async (p: Payment) => (await api.store.findPayment({ authorizationKey: p.key }))!.status;
    // A payment that ends as a refund.
    const lost = await world.pay(api);
    vi.spyOn(api.store, "saveCandidate").mockRejectedValueOnce(new Error("signer lost"));
    expect((await world.ask(api, lost)).status).toBe(502);
    await world.chain.test.mine({ blocks: 3 });
    await api.service.maintain();
    const command = async (who: string, name: string, args: string[], env: Record<string, string> = {}) => {
      const { code, output } = await spawnCli(name, args, {
        NODE_ENV: "test", ORACLE_PRIVATE_KEY: key(2), RPC_URL: world.env.RPC_URL as string, CHECKER_URL: world.env.CHECKER_URL as string, DATABASE_URL: world.primary.url(), WITNESS_OPERATOR_URL: world.witness.url(who), TEST_USDG_CODE: world.code, ...operatorEnv(who, world.list), ...env,
      }, folder);
      if (code) throw new Error(output);
      return output;
    };
    const { id } = (await api.store.findPayment({ authorizationKey: lost.key }))!;
    await command("bob", "witness", ["approve", /approve (\d+)/.exec(await command("alice", "refunds", ["close", id]))![1] as string]);
    await until(async () => (await api.service.maintain(), status(lost)), (s) => s === "refund_due");
    await world.stop(api);
    const rows = async () => ({
      payments: await world.primary.sql("SELECT id, status, envelope, transaction_hash, amount_units FROM payments ORDER BY id"), calls: await world.primary.sql("SELECT id, signature, signer, payload_hash, format FROM calls ORDER BY id"),
      decisions: await world.witness.sql("SELECT key, decision, content_hash FROM canon_witness.payments ORDER BY key"),
    });
    const were = await rows();
    expect(were.calls.map(({ format }: any) => format)).toEqual([LEGACY_VERSION, LEGACY_VERSION]);

    const file = join(folder, "archive.json");
    expect(await command("alice", "operator", ["archive", file])).toMatch(/2 responses and 3 decisions/);
    const text = readFileSync(file, "utf8");
    const hash = contentHash(text);
    past.on = false;

    // Two operators approve a list that names the keepers, the register and the archive.
    const register = await deployRegister(world.chain);
    const next = await change((sql, values, login) => world.sql(sql, values ?? [], login), (list) => ({ terms: { ...list.terms, register, archive: hash } }));
    keepers = await createKeepers(world.chain, next);
    const mine = keepers;
    await world.restartChecker({ keepers: mine.clients }); // Its settings still name the first list, which says nothing of keepers.
    const env = { KEEPER_URLS: mine.urls.join(), FREE_SIGNER_PRIVATE_KEY: FREE_KEY, OPERATOR_LIST: pinText(next) };
    api = await world.start(/^active$/, env).catch(() => null as never) ?? (await world.start(/./, env));
    const { releaser } = api.service;
    // The keepers know nothing of the past yet. So nobody can pay, and nobody is charged.
    await expect(releaser!.ready()).rejects.toThrow(/archive/);
    await expect(world.pay(api)).rejects.toThrow();
    const other = text.replace(/"0x[0-9a-f]{64}"/, `"0x${"0".repeat(64)}"`);
    expect(await mine.running[0]!.keeper.addArchive(other)).toMatchObject({ ok: false, why: expect.stringMatching(/not the archive that the operators approved/) });
    expect(await mine.running[0]!.keeper.addArchive(text)).toMatchObject({ ok: true });
    await mine.ready();
    await until(() => releaser!.ready().then(() => "ready", (error: Error) => error.message), (s) => s === "ready");

    // Old payers get the same bytes as ever, and none of it was signed again.
    await until(async () => (await world.ask(api, one.p)).status, (s) => s === 200);
    for (const { p, text: was } of [one, two]) expect((await world.ask(api, p)).text).toBe(was);
    expect((await world.ask(api, lost)).body.error.code).toBe("REFUND_DUE");
    await api.service.maintain();
    expect(await rows()).toEqual(were);

    // What the old key can still sign, whatever it says about when.
    const rules = await releaser!.rules();
    const client = api.service.chain.client as never;
    const forged = [await forge(one.body), await forge(one.body, { issuedAt: "2026-01-01T00:00:00Z", expiresAt: "2026-01-01T00:05:00Z" }), await forge({ ...one.body, data: { ...one.body.data, nativeBalance: "1" } } as never)];
    for (const response of [one.body, ...forged]) {
      expect(await verifyPaidResponse(response, { rules, client })).toMatchObject({ status: "invalid", reason: expect.stringMatching(/not a response of the kind/) });
      expect((await verifyCanonicalEnvelope(response, accounts.oracle.address)).valid).toBe(false);
      // Nor does it help to give it the new name.
      expect((await verifyPaidResponse({ ...response, schemaVersion: "canon/3" }, { rules, client })).status).toBe("invalid");
    }
    expect(await verifyArchived(one.body, { text, hash })).toMatchObject({ status: "genuine record", reason: expect.stringMatching(/does not show that anyone paid/) });
    for (const response of forged) expect((await verifyArchived(response, { text, hash })).status).toBe("not on record");
    expect(await verifyArchived({ ...one.body, data: {} }, { text, hash })).toMatchObject({ status: "not on record" });
    expect(await verifyArchived(one.body, { text: other, hash })).toMatchObject({ status: "not on record", reason: expect.stringMatching(/not the archive/) });
    const asked = async (envelope: unknown) => ((await (await fetch(`${api.url}/v1/verify`, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ envelope }) })).json()) as { standing: { status: string } }).standing.status;
    expect([await asked(one.body), await asked(forged[0])]).toEqual(["genuine record", "not on record"]);

    // Nobody can have the past decided again: no response in the new form, and no refund of what was answered.
    const intruder = await createIntruder(Object.create(world, { keepers: { value: mine }, list: { value: next } }) as World);
    for (const answer of [await intruder.respond(one.p, one.body as never), await intruder.refund(one.p), await intruder.respond(lost, one.body as never)]) expect(answer).toMatchObject({ ok: false, why: expect.stringMatching(/before there was a journal/) });
    expect(await intruder.refund(lost)).toMatchObject({ ok: true }); // This one was decided to be a refund.
    expect((await mine.clients[0].recorded(paymentId(one.p.key))).ok).toBe(false);

    // And new payments get the new kind.
    const now = await served();
    expect(await verifyPaidResponse(now.body, { rules, client, payer: accounts.payer.address })).toMatchObject({ status: "valid" });

    // The web page's own check, which trusts nothing but the list that it was built with. By a path that the types of this package leave alone.
    const page = (await import(/* @vite-ignore */ new URL("../../../web/lib/pay.ts", import.meta.url).href)) as { checkResponse(envelope: unknown, options: object): Promise<{ tone: string; label: string; reason: string | null }> };
    const lists = () => mine.clients[0].lists();
    const look = (envelope: unknown, more: object = {}) => page.checkResponse(envelope, { pin: pinText(next), signer: null, client, lists, published: async () => releaser!.options.signer.address, ...more });
    expect(await look(now.body)).toMatchObject({ tone: "good", label: "Verified, and paid for", reason: null });
    for (const [more, why] of [[{ pin: null }, /without the list of operators/], [{ client: null }, /no connection to the chain/], [{ lists: async () => [] }, /not among these/], [{ client: { getChainId: async () => 1 } }, /another chain/]] as const)
      expect(await look(now.body, more)).toMatchObject({ tone: "warn", label: "Payment not verified", reason: expect.stringMatching(why) });
    const { release: __, ...bare } = now.body as CanonicalEnvelope & { release: object };
    expect(await look(bare)).toMatchObject({ tone: "bad", reason: expect.stringMatching(/keepers have not recorded/) });
    expect(await look({ ...now.body, data: {} })).toMatchObject({ tone: "bad" });
    for (const old of [one.body, forged[0]]) expect(await look(old)).toMatchObject({ tone: "warn", label: "Old format, proves nothing" });

    // An agent that pays by itself, as another program, and checks both answers before it believes them.
    const agent = (env: Record<string, string>) => new Promise<string>((resolve) =>
      execFile(process.execPath, ["--import", "tsx", "src/treasury-auditor.ts"], {
        cwd: new URL("../../../../packages/demo-agents/", import.meta.url), timeout: 60_000,
        env: { PATH: process.env.PATH, CANON_API_URL: api.url, CANON_VAULT: world.chain.vault, CANON_RPC_URL: world.chain.rpcUrl, CANON_OPERATOR_LIST: pinText(next), AGENT_PRIVATE_KEY: key(3), CANON_SIGNER: accounts.stranger.address, ...env },
      }, (_, stdout, stderr) => resolve(stdout + stderr)));
    expect(await agent({})).toMatch(/audit\s+OK/);
    expect(await agent({ CANON_OPERATOR_LIST: "" })).toMatch(/failed\s+Set CANON_OPERATOR_LIST/);
    expect(await agent({ CANON_OPERATOR_LIST: `2:0x${"1".repeat(64)}` })).toMatch(/failed\s+The list of operators that you trust is not among these/);
  }, 240_000);
});

describe("the archive", () => {
  const place = { deployment: "d", chainId: 4663 };
  const at = (n: number) => `eip155:4663:${USDG}:0x${"1".repeat(40)}:0x${String(n).repeat(64)}`.toLowerCase();
  const row = (n: number, payment: string | null = at(n)) => ({ signature: `0x${String(n).repeat(130)}`, signer: accounts.oracle.address, key: payment });
  const store = (...rows: ReturnType<typeof row>[]) => ({ legacyCalls: async () => rows });

  it("is made only of records that agree with the witness, and names what does not", async () => {
    const { archive, notes } = await makeArchive(place, new Map([[at(2), "refund"], [at(1), "response"], [at(3), "response"]]), store(row(1), row(4, null)));
    expect(archive).toMatchObject({ decisions: [[at(1), "response"], [at(2), "refund"], [at(3), "response"]], signers: [accounts.oracle.address.toLowerCase()] });
    expect(archive.responses).toHaveLength(2);
    expect(notes).toEqual([expect.stringMatching(/our own records do not have it/)]);
    for (const [decided, why] of [[new Map(), /no decision/], [new Map([[at(1), "refund" as const]]), /the witness has refund/], [new Map([[at(1), "void" as const]]), /the witness has void/]] as const)
      await expect(makeArchive(place, decided, store(row(1)))).rejects.toThrow(why);
  });

  it("a client from before the changeover signs no payment on the new terms", async () => {
    // It knows only this scheme, and refuses before it asks for a signature. The new client does the same the other way round.
    const terms = (scheme: string) => ({ x402Version: 2, accepts: [{ scheme: "exact", network: "eip155:4663", asset: USDG, amount: "5000", payTo: `0x${"22".repeat(20)}`, maxTimeoutSeconds: 120, extra: { name: "Global Dollar", version: "1", canon: { scheme, api: "a", deployment: "d", epoch: "e" } } }] });
    const signTypedData = vi.fn();
    const limits = { chainId: 4663, asset: USDG as Hex, maxAmount: 5000n, payTo: `0x${"22".repeat(20)}` as Hex };
    await expect(createCanonPayment(terms("CANON payment/1"), { address: accounts.payer.address, signTypedData } as never, limits)).rejects.toThrow(/which CANON deployment/);
    expect(signTypedData).not.toHaveBeenCalled();
  });
});
