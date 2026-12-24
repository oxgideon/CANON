import { type AddressInfo, connect, createServer } from "node:net";
import { merkleRoot, randomNonce } from "@canon/core";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { leafOf } from "../../src/checkpoints.js";
import { type LeafRow, type Store, openStore } from "../../src/db/store.js";
import { type Chain, POSTGRES, accounts, onPostgres, postgresFor, startChain } from "../harness.js";
import { WALLET, sleep } from "./client.js";
import { openFinding } from "./finding.js";
import { boot } from "./process.js";

it("has a Postgres server to test against in CI", () => {
  if (process.env.CI) expect(POSTGRES, "set TEST_POSTGRES_URL").toBeTruthy();
});

// These need a real server: PGlite has no connections to lose and nothing to race with.
describe.skipIf(!POSTGRES)("on a real Postgres server", () => {
  let chain: Chain;
  beforeAll(async () => void (chain = await startChain()), 60_000);
  afterAll(() => chain?.stop());
  const killConnections = (name: string, state = "") =>
    onPostgres((client) => client.query(`SELECT pg_terminate_backend(pid) FROM pg_stat_activity WHERE datname = $1 ${state}`, [name]));

  it("H3: a database restart must not kill the API", async () => {
    const database = await postgresFor(":memory:");
    const api = await boot({ RPC_URL: chain.rpcUrl, DATABASE_URL: database.url }, 1024);
    try {
      expect((await fetch(api.url + WALLET)).status).toBe(200);
      await killConnections(database.name);
      expect(await api.alive()).toBe("alive");
      expect((await fetch(api.url + WALLET)).status).toBe(200);
    } finally {
      api.kill();
    }
  });

  it("H3: a connection lost in the middle of a transaction must not kill the API either", async () => {
    const { url, name } = await postgresFor(":memory:");
    const store = await openStore(url);
    const broken = store.db.transaction(async (tx) => {
      await tx.select().from(store.t.checkpoints);
      await killConnections(name);
      await sleep(200);
      await tx.select().from(store.t.checkpoints);
    });
    await expect(broken).rejects.toThrow();
    await store.ping();
    await store.close();
  });
  it("H3: a database that stops answering makes requests fail, not hang", async () => {
    const { url } = await postgresFor(":memory:");
    const [server, target] = [new URL(url), new URL(url)];
    let frozen = false;
    const proxy = createServer((socket) => {
      const upstream = connect(Number(server.port), server.hostname);
      socket.on("data", (data) => frozen || upstream.write(data)).on("error", () => {}).on("close", () => upstream.destroy());
      upstream.on("data", (data) => frozen || socket.write(data)).on("error", () => {}).on("close", () => socket.destroy());
    });
    await new Promise<void>((resolve) => proxy.listen(0, "127.0.0.1", resolve));
    target.port = String((proxy.address() as AddressInfo).port);
    target.hostname = "127.0.0.1";
    const store = await openStore(target.href, { timeoutMs: 500 });
    await store.ping();
    frozen = true;
    const started = Date.now();
    await expect(store.ping()).rejects.toThrow();
    expect(Date.now() - started).toBeLessThan(2000);
    frozen = false;
    await store.ping();
    await store.close();
    proxy.close();
  });

  describe("R1: a transaction that times out must not harm the ones after it", () => {
    /** A store whose connections can be made to stall. What was sent meanwhile arrives late, as after a network fault. */
    async function stalling(url: string, timeoutMs: number) {
      const [server, target] = [new URL(url), new URL(url)];
      let late: (() => void)[] | null = null;
      const proxy = createServer((socket) => {
        const upstream = connect(Number(server.port), server.hostname);
        const pass = (deliver: () => void) => void (late ? late.push(deliver) : deliver());
        socket.on("data", (data) => pass(() => upstream.write(data))).on("error", () => {}).on("close", () => upstream.destroy());
        upstream.on("data", (data) => pass(() => socket.write(data))).on("error", () => {}).on("close", () => socket.destroy());
      });
      await new Promise<void>((resolve) => proxy.listen(0, "127.0.0.1", resolve));
      [target.hostname, target.port] = ["127.0.0.1", String((proxy.address() as AddressInfo).port)];
      return {
        store: await openStore(target.href, { timeoutMs }),
        stall: () => void (late = []),
        resume: () => {
          const waiting = late ?? [];
          late = null;
          for (const deliver of waiting) deliver();
        },
        close: () => void proxy.close(),
      };
    }
    const claim = (store: Store) =>
      store.claimPayment({
        payer: "0xp", authorizationNonce: "0x1", authorizationKey: "key", signatureHash: "0x", requestHash: "0x", retrievalHash: "0x", endpoint: "/v1/quote", network: "eip155:4663",
        asset: "0xa", payTo: "0xt", amountUnits: "1", validBefore: 2_000_000_000, claimedAtBlock: "0",
      }, "lease");
    const prepare = (store: Store, id: string) => store.preparePayment(id, { payload: "{}", payloadHash: "0x", responseNonce: "0x2", readAt: 1, clientNonce: true });

    it("a lock that outlasts it: later writes are durable, and the work can be done again", async () => {
      const { url, name } = await postgresFor(":memory:");
      const store = await openStore(url, { timeoutMs: 500 });
      const { id } = (await claim(store))!;
      await onPostgres(async (other) => {
        await other.query("BEGIN; LOCK TABLE payments IN ACCESS EXCLUSIVE MODE");
        const refused = expect(prepare(store, id)).rejects.toThrow();
        await sleep(1500); // Long enough for a ROLLBACK to time out as well.
        await refused;
        await other.query("COMMIT");
        await sleep(100);
        expect((await other.query("SELECT state FROM pg_stat_activity WHERE datname = $1 AND state LIKE 'idle in transaction%'", [name])).rows).toEqual([]);
        // Whatever the store reports as written, another connection can see.
        expect(await store.claimNonce("0xabc")).toBe(true);
        expect((await other.query("SELECT 1 FROM nonces WHERE nonce = '0xabc'")).rowCount).toBe(1);
        await sleep(700);
        expect(await store.claimNonce("0xabc")).toBe(false);
        expect(await prepare(store, id)).toMatchObject({ status: "prepared" });
        expect((await other.query("SELECT status FROM payments")).rows).toEqual([{ status: "prepared" }]);
      }, name);
      await store.close();
    }, 20_000);

    it("a stall as more transactions begin than there are connections: the store recovers by itself", async () => {
      const link = await stalling((await postgresFor(":memory:")).url, 500);
      const { store } = link;
      await Promise.all(Array.from({ length: 10 }, () => store.ping()));
      link.stall();
      const outcomes = await Promise.all(Array.from({ length: 12 }, () => store.createCheckpoint(0, 1, () => "0x").then(() => "done", () => "failed")));
      expect(new Set(outcomes)).toEqual(new Set(["failed"]));
      link.resume();
      await store.ping();
      expect(await store.createCheckpoint(0, 1, () => "0x")).toBeNull();
      expect(await store.claimNonce("0xabc")).toBe(true);
      await store.close();
      link.close();
    }, 20_000);

    it("a stall at COMMIT: failure is reported, and doing it again gives one result", async () => {
      const { url, name } = await postgresFor(":memory:");
      const link = await stalling(url, 500);
      const { id } = (await claim(link.store))!;
      const attempt = link.store.db.transaction(async (tx) => {
        await tx.update(link.store.t.payments).set({ status: "prepared" });
        link.stall();
      });
      await expect(attempt).rejects.toThrow();
      link.resume();
      await sleep(100);
      expect(["prepared", "claimed"]).toContain((await link.store.findPayment({ id }))?.status);
      expect(await prepare(link.store, id)).toMatchObject({ status: "prepared" });
      await onPostgres(async (other) => expect((await other.query("SELECT status FROM payments")).rows).toEqual([{ status: "prepared" }]), name);
      await link.store.close();
      link.close();
    }, 20_000);

    it("a transaction that the database rolled back is never reported as done", async () => {
      const store = await openStore((await postgresFor(":memory:")).url);
      const swallowed = store.db.transaction(async (tx) => {
        await tx.insert(store.t.nonces).values({ nonce: "0x1", createdAt: 1 });
        await tx.insert(store.t.nonces).values({ nonce: "0x1", createdAt: 1 }).catch(() => {});
        return "done";
      });
      await expect(swallowed).rejects.toThrow(/rolled back/);
      expect(await store.claimNonce("0x1")).toBe(true);
      await store.close();
    });
  });

  openFinding("L4: two processes must not put the same receipts in two checkpoints", /cannot be reproduced/, async () => {
    const { url } = await postgresFor(":memory:");
    const [a, b] = [await openStore(url), await openStore(url)];
    try {
      const at = Date.now() - 60_000;
      await a.db.insert(a.t.calls).values(Array.from({ length: 300 }, (_, i) => ({
        id: `r${String(i).padStart(3, "0")}`, endpoint: "/v1/quote", transport: "rest" as const, payloadHash: randomNonce(), nonce: randomNonce(), signer: accounts.oracle.address,
        signature: randomNonce(), issuedAt: at, expiresAt: at, createdAt: at, isStale: false, latencyMs: 1,
      })));
      const root = (receipts: LeafRow[]) => merkleRoot(receipts.map(leafOf));
      const made = await Promise.all([a.createCheckpoint(Date.now(), 5000, root), b.createCheckpoint(Date.now(), 299, root)]);
      for (const checkpoint of made) {
        if (!checkpoint) continue;
        const leaves = await a.checkpointCalls(checkpoint.id);
        if (leaves.length !== checkpoint.leafCount || root(leaves) !== checkpoint.root) throw new Error(`a checkpoint of ${checkpoint.leafCount} receipts cannot be reproduced from its ${leaves.length}`);
      }
    } finally {
      await a.close();
      await b.close();
    }
  });
});
