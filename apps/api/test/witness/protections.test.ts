// The witness's protections are taken away one at a time. The attacks then have to work, or the other tests prove nothing.
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from "vitest";
import type { PrimaryDecider } from "../../src/witness.js";
import { startApi } from "../harness.js";
import { HAS_CLUSTERS } from "./cluster.js";
import { type World, createWorld, sleep } from "./world.js";

describe.skipIf(!HAS_CLUSTERS)("M11: without one of its protections, a restore sells a second response", () => {
  let world: World;
  beforeAll(async () => void (world = await createWorld()), 90_000);
  afterEach(async () => {
    vi.restoreAllMocks();
    await world.stopAll();
  });
  afterAll(() => world?.close(), 60_000);

  /** Changes one of the witness's functions for a while. */
  const weaken = async (name: string, from: string, to: string) => {
    const [{ source }] = (await world.sql("SELECT pg_get_functiondef(oid) AS source FROM pg_proc WHERE proname = $1 AND pronamespace = 'canon_witness'::regnamespace ORDER BY pronargs DESC", [name])) as [{ source: string }];
    expect(source).toContain(from);
    await world.sql(source.replace(from, to));
  };
  const attack = async (work: () => Promise<void>) => {
    await world.stop(await world.start()); // Everything is in order before.
    await Promise.all([world.primary.dump("safe-p.dump"), world.witness.dump("safe-w.dump")]);
    const known = new Map([...world.seen].map(([key, { bodies }]) => [key, bodies.size]));
    try {
      await work();
      await expect(world.judge()).rejects.toThrow(/one payment bought 2 different responses/);
    } finally {
      await Promise.all([world.primary.restoreDump("safe-p.dump"), world.witness.restoreDump("safe-w.dump")]);
      // The judge should go on to judge the rest.
      for (const [key, entry] of world.seen) if (entry.bodies.size > (known.get(key) ?? 1)) entry.bodies = new Set([...entry.bodies].slice(0, 1));
    }
  };

  it("no witness at all", () => attack(async () => {
    const alone = { WITNESS_DATABASE_URL: "" };
    const start = async () => {
      const api = await startApi({ ...world.env, ...alone });
      (api.service.payments.decider as PrimaryDecider).ready = async () => {}; // It refuses a database that once had a witness.
      return api;
    };
    let api = await start();
    const p = await world.pay(api);
    await world.primary.dump("x-p.dump");
    expect((await world.ask(api, p)).status).toBe(200);
    await api.close();
    await world.primary.restoreDump("x-p.dump");
    api = await start();
    await sleep(1100); // Another second, another signature.
    expect((await world.ask(api, p)).status).toBe(200);
    await api.close();
  }), 60_000);

  it("no hold at a cold start", () => attack(async () => {
    await weaken("open", "SET held = 'cold start' WHERE", "SET held = held WHERE");
    let api = await world.start();
    const p = await world.pay(api);
    vi.spyOn(api.store, "saveCandidate").mockRejectedValueOnce(new Error("process died"));
    expect((await world.ask(api, p)).status).toBe(502);
    await Promise.all([world.primary.dump("x-p.dump"), world.witness.dump("x-w.dump")]);
    expect((await world.ask(api, p)).status).toBe(200);
    await world.stop(api);
    await Promise.all([world.primary.restoreDump("x-p.dump"), world.witness.restoreDump("x-w.dump")]);
    // What was saved before the crash would give the same bytes. Reading again does not.
    await world.primary.sql("UPDATE payments SET read_at = 1");
    api = await world.start();
    expect((await world.ask(api, p)).status).toBe(200);
    await world.stop(api);
  }), 60_000);

  it("payments that do not name the epoch", () => attack(async () => {
    const identity = { id: "fixed", epoch: "fixed" };
    let api = await world.start();
    vi.spyOn(api.service.payments.decider, "identity").mockResolvedValue(identity);
    const p = await world.pay(api);
    await Promise.all([world.primary.dump("x-p.dump"), world.witness.dump("x-w.dump")]);
    expect((await world.ask(api, p)).status).toBe(200);
    await world.stop(api);
    await Promise.all([world.primary.restoreDump("x-p.dump"), world.witness.restoreDump("x-w.dump")]);
    api = await world.start();
    vi.spyOn(api.service.payments.decider, "identity").mockResolvedValue(identity);
    await sleep(1100);
    expect((await world.ask(api, p)).status).toBe(200);
    await world.stop(api);
  }), 60_000);
});
