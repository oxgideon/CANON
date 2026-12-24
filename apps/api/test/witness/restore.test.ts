// M11: what happens to payments when a database goes back in time. Real API, chain and Postgres servers.
import { randomNonce } from "@canon/core";
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from "vitest";
import type { Api } from "../harness.js";
import { spawnCli } from "./cli.js";
import { HAS_CLUSTERS } from "./cluster.js";
import { type World, createWorld, until } from "./world.js";

describe.skipIf(!HAS_CLUSTERS)("M11: a restore must not let one payment buy two responses", () => {
  let world: World;
  let n = 0;
  beforeAll(async () => void (world = await createWorld()), 90_000);
  afterEach(async () => {
    vi.restoreAllMocks();
    await world.stopAll();
    await world.judge();
  });
  afterAll(() => world?.close());
  const served = async (api: Api) => {
    const p = await world.pay(api);
    const answer = await world.ask(api, p);
    expect(answer.status).toBe(200);
    return { p, text: answer.text };
  };
  const quarantine = async () => {
    const { code, output } = await spawnCli("witness", ["quarantine"], { WITNESS_OPERATOR_URL: world.witness.url("alice"), DATABASE_URL: world.primary.url() });
    expect(output).toMatch(/records put back/);
    expect(code).toBe(0);
    // Stands in for the 16 minutes that this really takes.
    await world.sql("UPDATE canon_witness.state SET min_valid_before = 0");
  };

  it.each([
    ["a dump, while the API is stopped", async (api: Api, then: () => Promise<void>) => {
      const file = `p${n++}.dump`;
      await world.primary.dump(file);
      await then();
      await world.stop(api);
      await world.primary.restoreDump(file);
      return world.start();
    }],
    ["a dump, under the running API", async (api: Api, then: () => Promise<void>) => {
      const file = `p${n++}.dump`;
      await world.primary.dump(file);
      await then();
      await world.primary.restoreDump(file);
      return api;
    }],
    ["the server's files", async (api: Api, then: () => Promise<void>) => {
      const backup = await world.primary.clone(`backup${n++}`);
      await then();
      await world.stop(api);
      await world.primary.stop();
      await world.primary.replaceWith(backup);
      await world.primary.start();
      return world.start();
    }],
    ["point-in-time recovery", async (api: Api, then: () => Promise<void>) => {
      const backup = await world.primary.clone(`backup${n++}`);
      await world.primary.sql("SELECT pg_create_restore_point('before')");
      await then();
      await world.primary.sql("SELECT pg_switch_wal()");
      await world.stop(api);
      await world.primary.stop();
      await world.primary.replaceWith(backup);
      await world.primary.recoverTo("before");
      return world.start();
    }],
  ])("our own database goes back, by %s", async (_, restore) => {
    let api = await world.start();
    const before = await served(api);
    const failed = await world.pay(api); // Signed, and first shown to CANON only after the backup.
    let later!: Awaited<ReturnType<typeof served>>;
    api = await restore(api, async () => {
      later = await served(api);
      vi.spyOn(api.store, "recordSigned").mockRejectedValueOnce(new Error("process died"));
      expect((await world.ask(api, failed)).status).toBe(502);
    });
    // Older than the backup: the same bytes as ever.
    expect(await world.ask(api, before.p)).toMatchObject({ status: 200, text: before.text });
    // Paid and answered after it: the text is lost, and there is no second one, nor a demand to pay again.
    for (const p of [later.p, failed]) {
      const answer = await world.ask(api, p);
      expect(["409 PAYMENT_HELD", "410 RESPONSE_EXPIRED"]).toContain(`${answer.status} ${answer.body.error.code}`);
      const stranger = { ...p, headers: { ...p.headers, "x-canon-retrieval-nonce": randomNonce() } };
      expect([403, 409, 422]).toContain((await world.ask(api, stranger)).status);
    }
    expect((await served(api)).text).toBeTruthy(); // And business goes on.
    await world.stop(api);
  }, 60_000);

  it("the witness goes back while everything runs: paid calls stop, free ones go on, and quarantine repairs it", async () => {
    const api = await world.start();
    const [a, unused] = [await served(api), await world.pay(api)];
    await world.witness.dump("w1.dump");
    const b = await served(api);
    await world.witness.restoreDump("w1.dump");
    await until(() => world.status(api), (s) => /halted/.test(s));
    expect((await world.ask(api, unused)).status).toBe(503);
    expect((await fetch(`${api.url}/v1/verify`, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ envelope: JSON.parse(a.text) }) })).status).toBe(200);
    expect(await (await fetch(`${api.url}/health`)).json()).toMatchObject({ payments: "unavailable" });
    await world.stop(api);
    const refused = await world.start(/halted: it has lost decisions/);
    await world.stop(refused);
    await quarantine();
    const repaired = await world.start();
    for (const { p, text } of [a, b]) expect(await world.ask(repaired, p)).toMatchObject({ status: 200, text });
    // It names an epoch from before the loss, so nobody can say whether it was used.
    expect((await world.ask(repaired, unused)).status).toBe(402);
    await served(repaired);
    await world.stop(repaired);
  }, 60_000);

  it("both go back to before the payment, so that neither knows of it", async () => {
    let api = await world.start();
    await Promise.all([world.primary.dump("both-p.dump"), world.witness.dump("both-w.dump")]);
    const lost = await served(api);
    await world.stop(api);
    await Promise.all([world.primary.restoreDump("both-p.dump"), world.witness.restoreDump("both-w.dump")]);
    api = await world.start();
    // The payment names an epoch that is over, and the chain says that it was taken.
    expect(await world.ask(api, lost.p)).toMatchObject({ status: 409, body: { error: { code: "PAYMENT_HELD", message: expect.stringMatching(/Do not sign another/) } } });
    await world.stop(api);
  }, 60_000);

  it("both go back to the middle of the payment: it is held until operators have looked", async () => {
    let api = await world.start();
    const p = await world.pay(api);
    vi.spyOn(api.store, "saveCandidate").mockRejectedValueOnce(new Error("process died"));
    expect((await world.ask(api, p)).status).toBe(502);
    await Promise.all([world.primary.dump("mid-p.dump"), world.witness.dump("mid-w.dump")]);
    const first = await world.ask(api, p);
    expect(first.status).toBe(200);
    await world.stop(api);
    await Promise.all([world.primary.restoreDump("mid-p.dump"), world.witness.restoreDump("mid-w.dump")]);
    api = await world.start();
    expect(await world.ask(api, p)).toMatchObject({ status: 409, body: { error: { code: "PAYMENT_HELD" } } });
    await world.chain.test.mine({ blocks: 3 });
    await api.service.maintain();
    const row = async () => api.store.findPayment({ authorizationKey: p.key });
    // Held means held: no response, and no refund either, even for one that is long overdue.
    await api.store.giveUp((await row())!.id, "test");
    await api.service.maintain();
    expect((await row())?.status).toBe("settled");
    await world.stop(api);
  }, 60_000);
});
