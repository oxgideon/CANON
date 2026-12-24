import { type AddressInfo, connect, createServer } from "node:net";
import { merkleRoot, randomNonce } from "@canon/core";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { leafOf } from "../../src/checkpoints.js";
import { type Receipt, openStore } from "../../src/db/store.js";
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

  openFinding("L4: two processes must not put the same receipts in two checkpoints", /cannot be reproduced/, async () => {
    const { url } = await postgresFor(":memory:");
    const [a, b] = [await openStore(url), await openStore(url)];
    try {
      const at = Date.now() - 60_000;
      await a.db.insert(a.t.calls).values(Array.from({ length: 300 }, (_, i) => ({
        id: `r${String(i).padStart(3, "0")}`, endpoint: "/v1/quote", transport: "rest" as const, payloadHash: randomNonce(), nonce: randomNonce(), signer: accounts.oracle.address,
        signature: randomNonce(), issuedAt: at, expiresAt: at, createdAt: at, isStale: false, latencyMs: 1,
      })));
      const root = (receipts: Receipt[]) => merkleRoot(receipts.map(leafOf));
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
