import { randomUUID } from "node:crypto";
import { rmSync } from "node:fs";
import { createServer as createHttpServer } from "node:http";
import { type AddressInfo, type Server, createServer } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { randomNonce } from "@canon/core";
import { x402Client } from "@x402/core/client";
import { ExactEvmScheme } from "@x402/evm/exact/client";
import { afterAll, afterEach, beforeAll, expect, it, vi } from "vitest";
import { startFacilitator } from "../facilitator.js";
import { type Api, type Chain, USDG, accounts, key, startApi, startChain } from "../harness.js";
import { PRICE, WALLET, authorize, longestFreeze, post, present, send, sleep, submitDirectly, termsOf, vaultBalance } from "./client.js";
import { document } from "./inputs.js";

// API and payment hardening from the security review, with the inputs that worked then. See docs/SECURITY.md.
let chain: Chain;
let facilitator: Awaited<ReturnType<typeof startFacilitator>>;
let paid: Record<string, string>;
const files: string[] = [];
const database = () => {
  const file = join(tmpdir(), `canon-${randomUUID()}.db`);
  files.push(file);
  return file;
};
beforeAll(async () => {
  chain = await startChain();
  facilitator = await startFacilitator(chain.rpcUrl, key(4), "facilitator-token");
  paid = { RPC_URL: chain.rpcUrl, X402_ENFORCE: "true", X402_PAY_TO: chain.vault, X402_FACILITATOR_URL: facilitator.url, X402_FACILITATOR_TOKEN: "facilitator-token", TIER_RATE_LIMITS: "9000,9000,9000,9000" };
}, 60_000);
afterEach(() => void vi.restoreAllMocks());
afterAll(() => {
  facilitator?.close();
  chain?.stop();
  for (const file of files) for (const suffix of ["", "-wal", "-shm", ".bak"]) rmSync(file + suffix, { force: true });
});

it("M1: 100 tool calls in one MCP request must not count as one", async () => {
  let rpcCalls = 0;
  const rpc = createHttpServer(async (request, response) => {
    let body = "";
    for await (const chunk of request) body += chunk;
    const parsed = JSON.parse(body);
    rpcCalls += Array.isArray(parsed) ? parsed.length : 1;
    response.writeHead(200, { "content-type": "application/json" }).end(await (await fetch(chain.rpcUrl, post(body))).text());
  });
  await new Promise<void>((resolve) => rpc.listen(0, "127.0.0.1", resolve));
  const api = await startApi({ RPC_URL: `http://127.0.0.1:${(rpc.address() as AddressInfo).port}` });
  try {
    const calls = Array.from({ length: 100 }, (_, i) => ({ jsonrpc: "2.0", id: i + 1, method: "tools/call", params: { name: "canon_wallet_state", arguments: { address: USDG } } }));
    const response = await fetch(`${api.url}/mcp`, { ...post(JSON.stringify(calls)), headers: { ...post("").headers, accept: "application/json, text/event-stream" } });
    expect(response.status).toBe(400);
    expect(await response.json()).toMatchObject({ jsonrpc: "2.0", id: null, error: { code: -32600, message: expect.stringMatching(/one at a time/) } });
    expect(rpcCalls).toBe(0);
  } finally {
    await api.close();
    rpc.closeAllConnections();
    rpc.close();
  }
});

it("M2: a caller must not escape the limit by changing address within one IPv6 /64", async () => {
  const api = await startApi({ RPC_URL: chain.rpcUrl });
  try {
    const allowed = async (address: (i: number) => string) => {
      let count = 0;
      for (let i = 0; i < 200; i++) if ((await api.app.inject({ url: "/v1/receipts", remoteAddress: address(i) })).statusCode === 200) count++;
      return count;
    };
    expect(await allowed(() => "9.9.9.9")).toBe(60);
    const rotating = await allowed((i) => `2600:1f18::${(i + 1).toString(16)}`);
    if (rotating > 60) throw new Error(`${rotating} of 200 requests were allowed`);
  } finally {
    await api.close();
  }
});

it("M3: neither a full checkpoint nor a receipt in it may freeze the API", async () => {
  const api = await startApi({ RPC_URL: chain.rpcUrl, REGISTRY_ADDRESS: chain.registry, CHECKPOINT_PRIVATE_KEY: key(1) });
  try {
    const at = Date.now() - 60_000;
    const rows = Array.from({ length: 5000 }, (_, i) => ({
      id: `r${i}`, endpoint: "/v1/quote", transport: "rest" as const, payloadHash: randomNonce(), nonce: randomNonce(), signer: accounts.oracle.address,
      signature: `${randomNonce()}00`, issuedAt: at, expiresAt: at + 1, createdAt: at, isStale: false, latencyMs: 1,
    }));
    for (let i = 0; i < rows.length; i += 500) await api.store.db.insert(api.store.t.calls).values(rows.slice(i, i + 500));
    const committing = await longestFreeze(async () => expect((await api.service.checkpoints.commit())?.leafCount).toBe(5000));
    const lookups = [];
    for (const id of ["r7", "r7", "r4999"]) lookups.push(await longestFreeze(async () => expect(((await (await fetch(`${api.url}/v1/receipts/${id}`)).json()) as any).checkpointProof.status).toBe("proven")));
    expect(Math.max(committing, ...lookups)).toBeLessThan(150);
    // The tree is kept, so more lookups read nothing.
    const reads = vi.spyOn(api.store, "checkpointCalls");
    await Promise.all(Array.from({ length: 20 }, (_, i) => fetch(`${api.url}/v1/receipts/r${i}`)));
    expect(reads).not.toHaveBeenCalled();
  } finally {
    await api.close();
  }
}, 90_000);

/** Stands in for websites and data providers that accept a connection and never answer: a proxy that stays silent. */
const [sockets, hosts] = [new Set<import("node:net").Socket>(), [] as string[]];
// One for all tests, because the first proxy that is used stays in use for the whole process.
const tarpit: Server = createServer((socket) => {
  sockets.add(socket.on("error", () => {}));
  socket.once("data", (data) => hosts.push(/^CONNECT ([^:]+)/.exec(data.toString())?.[1] ?? ""));
});
beforeAll(() => new Promise<void>((resolve) => tarpit.listen(0, "127.0.0.1", resolve)));
afterAll(() => void tarpit.close());
async function withTarpit(env: Record<string, string>, body: (api: Api, asked: (host: string) => number) => Promise<void>): Promise<void> {
  for (const name of ["HTTPS_PROXY", "https_proxy"]) vi.stubEnv(name, `http://127.0.0.1:${(tarpit.address() as AddressInfo).port}`);
  for (const name of ["NO_PROXY", "no_proxy"]) vi.stubEnv(name, "127.0.0.1");
  hosts.length = 0;
  const api = await startApi({ RPC_URL: chain.rpcUrl, OUTBOUND_USE_ENV_PROXY: "true", HTTP_TIMEOUT_MS: "2000", TIER_RATE_LIMITS: "9000,9000,9000,9000", ...env });
  try {
    await body(api, (host) => hosts.filter((h) => h.endsWith(host)).length);
  } finally {
    await api.close();
    for (const socket of sockets) socket.destroy();
    sockets.clear();
    vi.unstubAllEnvs();
    // Until the client has noticed that they are closed, the next test's first request would fail on one of them.
    await sleep(100);
  }
}
/** Milliseconds until an onchain read is answered. */
async function chainRead(api: Api): Promise<number> {
  const started = Date.now();
  expect((await send(api)).status).toBe(200);
  return Date.now() - started;
}
/** Counts the requests that had a slot until the provider's time was up. */
function counted(all: Promise<{ body: string }>[]) {
  let finished = 0;
  for (const one of all) void one.then(({ body }) => void (/timed out/.test(body) && finished++));
  return { all, finished: () => finished };
}
const normalizeAs = (api: Api, remoteAddress: string, payload: object) => api.app.inject({ method: "POST", url: "/v1/normalize", remoteAddress, payload });

it("M4: slow documents must not hold up onchain reads", () => withTarpit({}, async (api, asked) => {
  const slow = Array.from({ length: 32 }, (_, i) => fetch(`${api.url}/v1/normalize`, post(JSON.stringify({ format: "json", url: `https://slow${i}.example.com/` }))));
  await sleep(300);
  const waited = await chainRead(api);
  await Promise.all(slow);
  expect(waited).toBeLessThan(1000);
  // Nor may a caller with many slow documents hold up the documents of another one.
  const flood = Array.from({ length: 20 }, () => normalizeAs(api, "9.9.9.9", { format: "json", url: "https://slow.example.com/" }));
  await sleep(100);
  const other = normalizeAs(api, "8.8.8.8", { format: "json", url: "https://other.example.com/" });
  await sleep(300);
  expect(asked("other.example.com")).toBe(1);
  // A document sent inline needs no website, so it does not wait for one either.
  const inline = Date.now();
  expect((await fetch(`${api.url}/v1/normalize`, post(document("json", "[1]")))).status).toBe(200);
  expect(Date.now() - inline).toBeLessThan(1000);
  await Promise.all([...flood, other]);
}), 30_000);

// M-1 of the phase 2 review: the SEC, Finnhub and Twelve Data were still asked in the slots meant for the chain.
const PROVIDERS = { SEC_USER_AGENT: "test canon@example.com", FINNHUB_API_KEY: "f", TWELVE_DATA_API_KEY: "t" };
const quote = (api: Api, remoteAddress: string, source: string) => api.app.inject({ url: `/v1/quote?symbol=ZZZ&source=${source}`, remoteAddress });
const ASK: Record<string, { host: string; ask: (api: Api, from: string) => Promise<{ statusCode: number; body: string }> }> = {
  "the SEC by CIK": { host: "sec.gov", ask: (api, from) => normalizeAs(api, from, { format: "sec-edgar", cik: "320193" }) },
  "the SEC by ticker": { host: "sec.gov", ask: (api, from) => normalizeAs(api, from, { format: "sec-edgar", ticker: "AAPL" }) },
  "the SEC by address": { host: "sec.gov", ask: (api, from) => normalizeAs(api, from, { format: "sec-edgar", url: "https://www.sec.gov/x.json" }) },
  Finnhub: { host: "finnhub.io", ask: (api, from) => quote(api, from, "finnhub") },
  "Twelve Data": { host: "twelvedata.com", ask: (api, from) => quote(api, from, "twelvedata") },
};
for (const [name, { host, ask }] of Object.entries(ASK))
  it(`M-1: a silent ${name} holds up neither onchain reads nor documents nor the other providers`, () => withTarpit({ ...PROVIDERS, MAX_CONCURRENT_READS: "8" }, async (api, asked) => {
    const { all, finished } = counted(Array.from({ length: 17 }, (_, i) => ask(api, `9.9.9.${i}`)));
    await sleep(300);
    expect(await chainRead(api)).toBeLessThan(1000);
    const others = [normalizeAs(api, "8.8.8.8", { format: "json", url: "https://other.example.com/" }), ...Object.values(ASK).filter((o) => o.host !== host).map((o) => o.ask(api, "8.8.8.8"))];
    await sleep(300);
    expect(asked("other.example.com")).toBe(1);
    for (const o of Object.values(ASK)) expect([o.host, asked(o.host) > 0]).toEqual([o.host, true]);
    // Each gives up after two seconds. So many are asked at once and no more, however many wait.
    await sleep(2000);
    expect(finished()).toBe(8);
    expect(await chainRead(api)).toBeLessThan(1000);
    await Promise.all([...all, ...others]);
  }), 30_000);

it("M-1: slow documents hold up no provider, and one caller cannot take all the slots of one", () => withTarpit({ ...PROVIDERS, MAX_CONCURRENT_DOCUMENTS: "2", MAX_DOCUMENTS_PER_CALLER: "2" }, async (api, asked) => {
  const slow = Array.from({ length: 8 }, () => normalizeAs(api, "9.9.9.9", { format: "json", url: "https://slow.example.com/" }));
  const greedy = counted(Array.from({ length: 12 }, () => quote(api, "9.9.9.9", "finnhub")));
  const other = counted([quote(api, "8.8.8.8", "finnhub")]);
  await sleep(300);
  expect(asked("finnhub.io")).toBeGreaterThan(0);
  await sleep(2300);
  expect([greedy.finished(), other.finished()]).toEqual([4, 1]);
  await Promise.all([...slow, ...greedy.all]);
}), 30_000);

it("M-1: a quote that goes from source to source holds one slot at a time", () => withTarpit({ ...PROVIDERS, MAX_CONCURRENT_READS: "1", MAX_CONCURRENT_PROVIDER_READS: "1", MAX_PROVIDER_READS_PER_CALLER: "1", HTTP_TIMEOUT_MS: "1000" }, async (api, asked) => {
  // The chain has no feed for this symbol, so Finnhub is asked, and then Twelve Data.
  const auto = quote(api, "9.9.9.9", "auto");
  await sleep(300);
  expect([asked("finnhub.io"), asked("twelvedata.com")]).toEqual([1, 0]);
  expect(await chainRead(api)).toBeLessThan(500);
  await sleep(1000);
  expect(asked("twelvedata.com")).toBe(1);
  // By now it has given Finnhub's only slot back, so the next caller does not wait for Twelve Data's answer.
  const started = Date.now();
  await quote(api, "8.8.8.8", "finnhub");
  expect(Date.now() - started).toBeLessThan(1300);
  expect((await auto).json().error.message).toMatch(/finnhub.*timed out.*twelvedata.*timed out/);
}), 30_000);

it("M-1: a quote is turned away, and not taken from another source, if its queue is full", () => withTarpit({ ...PROVIDERS, MAX_CONCURRENT_PROVIDER_READS: "1", READ_QUEUE_SIZE: "0" }, async (api, asked) => {
  const first = quote(api, "9.9.9.9", "finnhub");
  await sleep(200);
  const refused = await quote(api, "8.8.8.8", "auto");
  expect([refused.statusCode, refused.json().error.code, asked("twelvedata.com")]).toEqual([503, "OVERLOADED", 0]);
  await first;
}), 30_000);

it("M10: one payment must not be served by two deployments that share an address", async () => {
  const [a, b] = [await startApi(paid), await startApi(paid)];
  try {
    const before = await vaultBalance(chain);
    for (let i = 0; i < 5; i++) {
      const p = await authorize(a);
      const stolen = { ...p.headers, "x-canon-retrieval-nonce": randomNonce() };
      // Neither the payer nor a stranger gets anything from the other deployment, before or after it is taken.
      const [own, theirs, others] = await Promise.all([send(a, p.headers), send(b, p.headers), send(b, stolen)]);
      // 502 if it is taken just while the other one looks. Then the answer has to say that it may have been charged.
      const isRefused = ({ status, body }: typeof own) => [402, 409].includes(status) || (status === 502 && body.payment?.status === "may_be_charged" && /Do not sign another/.test(body.error.message));
      expect([own.status, isRefused(theirs), isRefused(others)]).toEqual([200, true, true]);
      for (const headers of [p.headers, stolen]) {
        const late = await send(b, headers);
        // Asking for another payment would make the payer pay twice.
        expect([late.status, late.body.error.code, late.body.error.message]).toEqual([409, "PAYMENT_HELD", expect.stringMatching(/Do not sign another/)]);
      }
    }
    expect((await vaultBalance(chain)) - before).toBe(5n * PRICE);
    expect(await b.store.db.select().from(b.store.t.payments)).toHaveLength(0);
  } finally {
    await a.close();
    await b.close();
  }
});

it("M10: a payment that CANON first sees after it was taken needs the payer's secret, and is found however it is old", async () => {
  const api = await startApi(paid);
  try {
    const [p, old] = [await authorize(api), await authorize(api)];
    const { transactionHash } = await submitDirectly(chain, p);
    // Everything about the payment is public now, except the secret.
    expect((await send(api, { ...p.headers, "x-canon-retrieval-nonce": randomNonce() })).body.error.code).toBe("PAYMENT_HELD");
    await chain.test.mine({ blocks: 300 });
    const answer = await send(api, p.headers);
    expect([answer.status, answer.body.attestation?.paymentTransactionHash]).toEqual([200, transactionHash]);
    // Beyond the blocks that are searched, it is refused at once and leaves nothing behind that is checked for ever.
    // Stands in for 108,000 more blocks: the search ends without having found the event.
    await submitDirectly(chain, old);
    vi.spyOn(api.service.chain.client, "getContractEvents").mockResolvedValue([] as never);
    expect((await send(api, old.headers)).body.error).toMatchObject({ code: "PAYMENT_HELD", message: expect.stringMatching(/too long ago/) });
    expect(await api.store.findPayment({ authorizationKey: old.key })).toBeNull();
  } finally {
    await api.close();
  }
}, 60_000);

it("M10: refuses, without charging, a payment made by a client that chose the nonce itself", async () => {
  const api = await startApi(paid);
  try {
    const terms = await termsOf(api);
    const payload = await new x402Client().register("eip155:4663", new ExactEvmScheme(accounts.payer)).createPaymentPayload(terms);
    const before = await vaultBalance(chain);
    const answer = await send(api, present(payload).headers);
    expect([answer.status, answer.body.error]).toEqual([402, expect.stringMatching(/nonce was not made from these terms/)]);
    expect(await vaultBalance(chain)).toBe(before);
  } finally {
    await api.close();
  }
});

// Copying a file is how SQLite is restored. Postgres is restored by other means, with the same effect on these rows.
it("M13: payments that arrive together must all settle when CANON runs the facilitator", async () => {
  const { X402_FACILITATOR_URL: _, X402_FACILITATOR_TOKEN: __, ...rest } = paid;
  const api = await startApi({ ...rest, X402_FACILITATOR_PRIVATE_KEY: key(4) });
  try {
    const payments = await Promise.all(Array.from({ length: 12 }, () => authorize(api)));
    const before = await vaultBalance(chain);
    // Transactions now wait in the pool for a block, as on a real chain.
    await chain.test.setAutomine(false);
    await chain.test.setIntervalMining({ interval: 1 });
    const answers = await Promise.all(payments.map((p) => send(api, p.headers)));
    const served = answers.filter((r) => r.status === 200).length;
    if (served < 12) throw new Error(`only ${served} of 12 were served`);
    expect((await vaultBalance(chain)) - before).toBe(12n * PRICE);
  } finally {
    await chain.test.setIntervalMining({ interval: 0 });
    await chain.test.setAutomine(true);
    await api.close();
  }
}, 60_000);

it("keeps the exact free path used above working", async () => {
  const api = await startApi({ RPC_URL: chain.rpcUrl });
  expect((await send(api, {}, WALLET)).status).toBe(200);
  expect((await fetch(`${api.url}/v1/normalize`, post(document("json", "[1]")))).status).toBe(200);
  await api.close();
});

// Last, because it moves the chain's clock.
it("M12: turning payments off must not strand paid responses, and no longer charges", async () => {
  const file = `file:${database()}`;
  const first = await startApi({ ...paid, DATABASE_URL: file });
  const [done, waiting, uncollected, early, unseen] = [await authorize(first), await authorize(first), await authorize(first, WALLET, undefined, 60), await authorize(first), await authorize(first)];
  const original = await send(first, done.headers);
  vi.spyOn(first.store, "recordSigned").mockRejectedValueOnce(new Error("process died"));
  expect((await send(first, waiting.headers)).status).toBe(502);
  // These two were presented but not charged: the facilitator failed.
  for (const p of [uncollected, early]) {
    facilitator.failNext("settle", 500);
    expect((await send(first, p.headers)).status).toBe(502);
  }
  await first.close();
  await sleep(1100);
  const second = await startApi({ ...paid, X402_ENFORCE: "false", DATABASE_URL: file });
  try {
    const charged = await vaultBalance(chain);
    expect((await send(second, done.headers)).text).toBe(original.text);
    expect((await send(second, waiting.headers)).body.attestation.paymentTransactionHash).toMatch(/^0x/);
    const calls = facilitator.calls.length;
    const refused = await send(second, uncollected.headers);
    expect([refused.status, refused.body.error.message]).toEqual([502, expect.stringMatching(/turned off.*without a payment/)]);
    // New calls are free, with or without a payment, and a stranger still needs the secret.
    for (const headers of [{}, unseen.headers]) expect((await send(second, headers)).body.attestation.paymentTransactionHash).toBeNull();
    expect((await send(second, { ...done.headers, "x-canon-retrieval-nonce": randomNonce() })).status).toBe(403);
    expect(facilitator.calls.length).toBe(calls);
    expect(await vaultBalance(chain)).toBe(charged);
    // A charge that was already on its way still buys its response.
    await submitDirectly(chain, early);
    expect((await send(second, early.headers)).body.attestation.paymentTransactionHash).toMatch(/^0x/);
    // One that never came is written off, and the payer is told that nothing is owed.
    await chain.test.increaseTime({ seconds: 121 });
    await chain.test.mine({ blocks: 4 });
    await second.service.maintain();
    expect((await send(second, uncollected.headers)).body.error).toMatchObject({ code: "INVALID_REQUEST", message: expect.stringMatching(/not taken.*without one/) });
  } finally {
    await second.close();
  }
});
