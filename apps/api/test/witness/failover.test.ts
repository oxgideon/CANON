// The witness's own failures: restarts, a lost server, a lost standby, and an API that is killed at the worst moments.
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from "vitest";
import type { Api } from "../harness.js";
import type { Payment } from "../attacks/client.js";
import { boot } from "../attacks/process.js";
import { HAS_CLUSTERS } from "./cluster.js";
import { type World, createWorld, sleep, until } from "./world.js";

describe.skipIf(!HAS_CLUSTERS)("M11: the witness fails", () => {
  let world: World;
  beforeAll(async () => void (world = await createWorld({ standby: true })), 90_000);
  afterEach(async () => {
    vi.restoreAllMocks();
    world.proxy.fault = () => "pass";
    await world.stopAll();
    await world.judge();
  });
  afterAll(() => world?.close(), 60_000);
  const epochOf = async (api: Api) => (await api.service.payments.decider.identity()).epoch;

  it("nothing is delivered while the standby is gone, and nothing is lost by it", async () => {
    const api = await world.start();
    const [epoch, p, q] = [await epochOf(api), await world.pay(api), await world.pay(api)];
    expect((await world.ask(api, p)).status).toBe(200);
    await world.standby!.stop("immediate");
    const stuck = await world.ask(api, q);
    expect(stuck.status).toBe(503);
    expect(world.status(api)).toMatch(/blocked/);
    expect(await world.isSpent(q)).toBe(false);
    await world.standby!.start();
    await until(() => world.status(api), (s) => s === "active");
    await world.ready(api);
    expect((await world.ask(api, q)).status).toBe(200);
    expect(await epochOf(api)).toBe(epoch);
  }, 60_000);

  it("SIGKILL of the API just before and after each message to the witness", async () => {
    // Each kill is followed by a cold start and, where the payment is held, by two operators.
    const outcomes: string[] = [];
    for (const [word, side] of [["register(", "client"], ["register(", "server"], ["propose(", "client"], ["propose(", "server"]] as const) {
      const api = await boot({ ...world.env }, 512);
      await until(async () => (await (await fetch(`${api.url}/health`)).json()) as { payments: string }, (h) => h.payments === "ready");
      const p = await world.pay(api);
      let asked = false;
      world.proxy.fault = (from, data) => {
        if (from === "client" && data.includes(word)) asked = true;
        if (!asked || from !== side) return "pass";
        api.kill();
        // "client": the message never arrives. "server": it was carried out, and nobody heard.
        return "cut";
      };
      await world.ask(api, p).catch(() => {});
      expect(asked).toBe(true);
      expect(await api.alive()).toMatch(/dead/);
      world.proxy.fault = () => "pass";
      await world.sql("UPDATE canon_witness.state SET lease_until = '-infinity'");
      await world.primary.sql("UPDATE payments SET lease_until = 0");
      const next = await world.start();
      const answer = await world.ask(next, p);
      expect(answer.status).not.toBe(402);
      if (answer.body.error?.code === "PAYMENT_HELD" && word === "propose(") {
        await world.confirm();
        expect((await world.ask(next, p)).status).toBe(200);
      }
      outcomes.push(`${word}${side}) ${world.seen.get(p.key)!.statuses.join(", ")}`);
      await world.stop(next);
    }
    expect(outcomes).toEqual([
      // Never registered, so never shown to a facilitator. It expires.
      "register(client) 409 PAYMENT_HELD",
      "register(server) 409 PAYMENT_HELD",
      "propose(client) 409 PAYMENT_HELD, 200",
      // Only proposed, so nothing is decided, and the checker was never asked.
      "propose(server) 409 PAYMENT_HELD, 200",
    ]);
  }, 100_000);

  it("a restart is refused until two people confirm. Then the epoch goes on, and so do its payments", async () => {
    const api = await world.start();
    const [epoch, p] = [await epochOf(api), await world.pay(api)];
    await world.witness.kill();
    expect((await world.ask(api, p)).status).toBe(503);
    await world.witness.start();
    await until(() => world.status(api), (s) => /restarted/.test(s));
    expect((await world.ask(api, p)).status).toBe(503);
    await world.confirm();
    await until(() => world.status(api), (s) => s === "active");
    await world.ready(api);
    expect(await epochOf(api)).toBe(epoch);
    expect((await world.ask(api, p)).status).toBe(200);
  }, 60_000);

  // Last, because it leaves the first server behind.
  it("the standby takes over with every decision, and an older copy in its place is noticed", async () => {
    const api = await world.start();
    const served: [Payment, string][] = [];
    for (let i = 0; i < 5; i++) {
      const p = await world.pay(api);
      served.push([p, (await world.ask(api, p)).text]);
    }
    const waiting = await world.pay(api);
    await world.witness.kill();
    await world.standby!.promote();
    await world.standby!.sql("ALTER SYSTEM RESET synchronous_standby_names");
    world.proxy.target = world.checkerProxy.target = world.standby!.port;
    world.proxy.cutAll();
    world.checkerProxy.cutAll();
    await until(() => world.status(api), (s) => /promoted/.test(s));
    await expect(api.service.payments.decider.identity()).rejects.toMatchObject({ code: "UPSTREAM_UNAVAILABLE" });
    // Until the new server has a standby of its own, nobody can even confirm.
    await world.standby!.stop();
    world.standby!.settings = world.standby!.settings.filter((s) => !s.startsWith("synchronous_standby_names"));
    await world.standby!.start();
    await expect(world.confirm()).rejects.toThrow(/no synchronous standby/);
    await world.standby!.sql("UPDATE canon_witness.state SET require_standby = false");
    await world.confirm();
    await until(() => world.status(api), (s) => s === "active");
    await world.ready(api);
    for (const [p, text] of served) expect(await world.ask(api, p)).toMatchObject({ status: 200, text });
    expect((await world.ask(api, waiting)).status).toBe(200);
    const kinds = await world.sql<{ n: string }>("SELECT count(*) AS n FROM canon_witness.payments WHERE decision = 'response'");
    expect(Number(kinds[0]!.n)).toBe([...world.seen.values()].filter((s) => s.bodies.size).length);

    // The old server comes back. It lacks what was decided since.
    await world.stop(api);
    await world.witness.start(["synchronous_standby_names="]);
    world.proxy.target = world.witness.port;
    const late = await world.start(/halted: it has lost decisions/);
    await sleep(200);
    await expect(late.service.payments.decider.identity()).rejects.toMatchObject({ code: "UPSTREAM_UNAVAILABLE" });
  }, 90_000);
});
