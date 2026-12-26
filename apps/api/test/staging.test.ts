// The door of the staging stack: what gets through to the test chain, and who gets in.
import { createServer } from "node:http";
import type { AddressInfo } from "node:net";
import { createCanonPayment } from "@canon/core/pay";
import { type Hex, createPublicClient, createWalletClient, defineChain, http, parseEther, recoverTypedDataAddress } from "viem";
import { generatePrivateKey, privateKeyToAccount } from "viem/accounts";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { type Chain, accounts, startChain } from "./harness.js";
import { type DemoWallet, LIMITS, Limiter, RPC_METHODS, isAllowed, payFor, rpcProblem, startGateway, visitorOf, visitorRpcProblem } from "./staging-gateway.js";

const PASSWORD = "a shared: password";
const basic = (text: string) => ({ authorization: `Basic ${Buffer.from(text).toString("base64")}` });

describe("the door of the staging stack", () => {
  let chain: Chain;
  let gateway: Awaited<ReturnType<typeof startGateway>>;
  let base: string;
  const seen: { url?: string; headers: Record<string, unknown> }[] = [];
  const echo = createServer((request, response) => (seen.push({ url: request.url, headers: request.headers }), response.end(`echo ${request.url}`)));
  beforeAll(async () => {
    chain = await startChain();
    await new Promise<void>((resolve) => echo.listen(0, "127.0.0.1", resolve));
    const behind = `http://127.0.0.1:${(echo.address() as AddressInfo).port}`;
    gateway = await startGateway({ host: "127.0.0.1", port: 0, web: behind, api: behind, rpc: chain.rpcUrl, password: PASSWORD });
    base = `http://127.0.0.1:${gateway.port}`;
  }, 60_000);
  afterAll(async () => {
    await gateway?.close();
    echo.close();
    chain?.stop();
  });
  const rpc = async (body: unknown, headers: Record<string, string> = basic(`me:${PASSWORD}`)) => {
    const answer = await fetch(`${base}/rpc`, { method: "POST", headers: { "content-type": "application/json", ...headers }, body: typeof body === "string" ? body : JSON.stringify(body) });
    return { status: answer.status, body: (await answer.json().catch(() => null)) as any };
  };
  const call = (method: unknown, params: unknown = [], more = {}) => ({ jsonrpc: "2.0", id: 1, method, params, ...more });

  it("lets nobody in without the password, except to ask whether it runs", async () => {
    for (const headers of [{}, basic("me:wrong"), basic(PASSWORD.slice(0, -1)), { authorization: `Bearer ${PASSWORD}` }, { authorization: "Basic" }] as Record<string, string>[])
      for (const path of ["/", "/api/v1/stats", "/rpc", "/API/v1/stats"]) expect((await fetch(base + path, { headers })).status, path).toBe(401);
    expect(await (await fetch(`${base}/healthz`)).text()).toBe("echo /health");
    expect(isAllowed(undefined, null)).toBe(true);
  });

  it("sends each path to its own server, and keeps the password to itself", async () => {
    const at = async (path: string) => (await fetch(base + path, { headers: basic(`me:${PASSWORD}`) })).text();
    expect(await at("/sandbox?a=1")).toBe("echo /sandbox?a=1");
    expect(await at("/api/v1/quote?symbol=AAPL")).toBe("echo /v1/quote?symbol=AAPL");
    expect(await at("/api?x=1")).toBe("echo /?x=1");
    expect(await at("/apis")).toBe("echo /apis");
    expect(JSON.stringify(seen)).not.toMatch(/authorization/i);
  });

  it("refuses everything with which anvil is administered, and changes nothing", async () => {
    const { address } = accounts.stranger;
    const before = [await chain.test.getBlockNumber({ cacheTime: 0 }), await chain.test.getBalance({ address })];
    const attempts = [
      ["anvil_setBalance", [address, "0x1"]], ["anvil_impersonateAccount", [address]], ["anvil_setCode", [address, "0x00"]], ["anvil_setStorageAt", [address, "0x0", `0x${"0".repeat(64)}`]], ["anvil_mine", ["0x5"]], ["anvil_reset", []],
      ["anvil_nodeInfo", []], ["anvil_dumpState", []], ["hardhat_setBalance", [address, "0x1"]], ["evm_mine", []], ["evm_revert", ["0x0"]], ["evm_setNextBlockTimestamp", ["0xffffffff"]], ["debug_traceTransaction", [`0x${"0".repeat(64)}`]],
      ["eth_sendTransaction", [{ from: address, to: address, value: "0x1" }]], ["eth_sendUnsignedTransaction", [{ from: address }]], ["eth_sign", [address, "0x00"]], ["eth_accounts", []], ["personal_sign", ["0x00", address]], ["txpool_content", []], ["ots_getApiLevel", []],
      ["ANVIL_MINE", []], [" anvil_mine", []], [["anvil_mine"], []], [null, []],
    ] as const;
    for (const [method, params] of attempts) expect(await rpc(call(method, params)), String(method)).toMatchObject({ status: 403, body: { error: { code: -32601 } } });
    // Not hidden among others, not with the name given twice, and not as something else than a call.
    expect((await rpc([call("eth_chainId"), call("anvil_mine", ["0x5"])])).status).toBe(403);
    expect((await rpc([[call("anvil_mine")]])).status).toBe(403);
    expect((await rpc('{"jsonrpc":"2.0","id":1,"method":"eth_chainId","method":"anvil_mine","params":[]}')).status).toBe(403);
    expect((await rpc('{"jsonrpc":"2.0","id":1,"method":"anvil_mine","method":"eth_chainId","params":[]}')).body.result).toBe("0x1237");
    expect((await rpc([])).status).toBe(403);
    expect((await rpc(Array.from({ length: 51 }, () => call("eth_chainId")))).status).toBe(403);
    expect((await rpc(call("eth_call", [{ to: address }, "latest", { [address]: { balance: "0x1" } }]))).status).toBe(403);
    expect((await rpc("{")).status).toBe(400);
    expect((await rpc(call("eth_chainId", [], { junk: "x".repeat(300_000) }))).status).toBe(413);
    expect((await fetch(`${base}/rpc`, { headers: basic(`me:${PASSWORD}`) })).status).toBe(405);
    expect([await chain.test.getBlockNumber({ cacheTime: 0 }), await chain.test.getBalance({ address })]).toEqual(before);
    expect([...RPC_METHODS].filter((name) => !/^(eth|net|web3)_/.test(name))).toEqual([]);
    expect(rpcProblem(call("eth_chainId"))).toBeNull();
  });

  it("still reads the chain and sends a transaction that its owner signed", async () => {
    const account = privateKeyToAccount(generatePrivateKey());
    await chain.test.setBalance({ address: account.address, value: parseEther("1") });
    const network = defineChain({ id: 4663, name: "test", nativeCurrency: { name: "Ether", symbol: "ETH", decimals: 18 }, rpcUrls: { default: { http: [base] } } });
    const transport = http(`${base}/rpc`, { fetchOptions: { headers: basic(`me:${PASSWORD}`) } });
    const reader = createPublicClient({ chain: network, transport, pollingInterval: 50 });
    const to = `0x${"77".repeat(20)}` as Hex;
    const hash = await createWalletClient({ account, chain: network, transport }).sendTransaction({ to, value: 5n });
    expect((await reader.waitForTransactionReceipt({ hash })).status).toBe("success");
    expect(await reader.getBalance({ address: to })).toBe(5n);
    expect((await rpc([call("eth_chainId"), call("eth_blockNumber", [], { id: 2 })])).body).toHaveLength(2);
  });
});

const [token, vault, register] = ["11", "22", "33"].map((byte) => `0x${byte.repeat(20)}` as Hex) as [Hex, Hex, Hex];
const [ticket, payer] = [privateKeyToAccount(generatePrivateKey()), privateKeyToAccount(generatePrivateKey())];
const wallet: DemoWallet = { ticket: ticket.address, payer, chainId: 846_630_999, asset: token, vault, most: 50_000n };
const terms = (more = {}) => ({
  x402Version: 2, accepts: [{ scheme: "exact", network: "eip155:846630999", asset: token, amount: "10000", payTo: vault, maxTimeoutSeconds: 300,
    extra: { name: "Global Dollar", version: "1", canon: { scheme: "CANON payment/2", api: "https://a.example", deployment: "d", epoch: "e" } }, ...more }],
});
const asked = (signer = ticket, more = {}) => createCanonPayment(terms(more), signer, { chainId: 846_630_999, asset: token, maxAmount: 10n ** 9n, payTo: vault });
const decode = (header: string) => JSON.parse(Buffer.from(header, "base64").toString());
const encode = (payment: unknown) => Buffer.from(JSON.stringify(payment)).toString("base64");

describe("the wallet of the public demo", () => {
  it("signs in place of the ticket, and changes nothing but who pays", async () => {
    const { headers } = await asked();
    const [before, header] = [decode(headers["PAYMENT-SIGNATURE"]), (await payFor(headers["PAYMENT-SIGNATURE"], wallet)) as string];
    const after = decode(header);
    expect(after.payload.authorization).toEqual({ ...before.payload.authorization, from: payer.address });
    expect(after.accepted).toEqual(before.accepted);
    const { signature, authorization: a } = after.payload;
    const types = { TransferWithAuthorization: [["from", "address"], ["to", "address"], ["value", "uint256"], ["validAfter", "uint256"], ["validBefore", "uint256"], ["nonce", "bytes32"]].map(([name, type]) => ({ name, type })) } as const;
    const by = (chainId: number) => recoverTypedDataAddress({ domain: { name: "Global Dollar", version: "1", chainId, verifyingContract: token }, types, primaryType: "TransferWithAuthorization", message: a, signature } as never);
    expect(await by(846_630_999)).toBe(payer.address);
    expect(await by(4663)).not.toBe(payer.address);
    expect(await payFor(headers["PAYMENT-SIGNATURE"], wallet), "asking again is no second payment").toBe(header);
  });

  it("signs nothing else", async () => {
    const good = decode((await asked()).headers["PAYMENT-SIGNATURE"]);
    const [a, t] = [good.payload.authorization, good.accepted];
    const wrong = [
      { ...a, to: payer.address }, { ...a, value: "50001" }, { ...a, value: "0" }, { ...a, value: "-1" }, { ...a, value: 10000 }, { ...a, value: "9".repeat(80) }, { ...a, validAfter: "1" }, { ...a, validBefore: "x" }, { ...a, nonce: "0x1" }, { ...a, to: null },
    ].map((authorization) => ({ ...good, payload: { authorization } }));
    for (const accepted of [{ ...t, network: "eip155:4663" }, { ...t, asset: vault }, { ...t, payTo: token }, { ...t, extra: null }, { ...t, extra: { name: 1, version: "1" } }, null]) wrong.push({ ...good, accepted });
    for (const payment of [...wrong, null, 1, [], {}, { payload: null }]) expect(await payFor(encode(payment), wallet), JSON.stringify(payment)).toMatchObject({ status: 400 });
    expect(await payFor("not base64 {", wallet)).toMatchObject({ status: 400 });
    expect(await payFor((await asked(privateKeyToAccount(generatePrivateKey()))).headers["PAYMENT-SIGNATURE"], wallet)).toBeNull();
  });
});

describe("the limits of the public demo", () => {
  it("counts by the address that the hosting service names, and never by one that a visitor could have written", () => {
    expect(visitorOf("100.64.0.3", "203.0.113.7")).toBe("203.0.113.7");
    expect(visitorOf("::ffff:10.0.0.1", "203.0.113.7")).toBe("203.0.113.7");
    // Straight from the internet, the header is the visitor's own.
    expect(visitorOf("198.51.100.1", "203.0.113.7")).toBe("198.51.100.1");
    expect(visitorOf("100.64.0.3", undefined)).toBe("100.64.0.3");
    for (const odd of ["1.2.3.4, 5.6.7.8", "x", "", ["1.2.3.4", "5.6.7.8"]]) expect(visitorOf("100.64.0.3", odd)).toBe("unknown");
    expect(visitorOf("10.0.0.1", "2001:db8:1:2:aaaa::1")).toBe(visitorOf("10.0.0.1", "2001:db8:1:2:bbbb::2"));
    expect(visitorOf(undefined, undefined)).toBe("unknown");
  });

  it("holds for one, for all together, until the time is over, and in memory", () => {
    let now = 0;
    const limiter = new Limiter({ ...LIMITS, call: [2, 3], page: [1, 100_000] }, () => now);
    expect([limiter.take("call", "a"), limiter.take("call", "a"), limiter.take("call", "a")]).toEqual([0, 0, 60]);
    expect([limiter.take("call", "b"), limiter.take("call", "c")], "a new address does not get past the limit for all").toEqual([0, 60]);
    now = 59_000;
    expect(limiter.take("call", "a")).toBe(1);
    now = 60_000;
    expect([limiter.take("call", "a", 3), limiter.take("call", "a", 2)]).toEqual([60, 0]);
    for (let i = 0; i < 5_000; i++) limiter.take("page", `v${i}`);
    expect([limiter.take("page", "one more"), limiter.take("page", "and another")]).toEqual([0, 60]);
  });
});

describe("the door of the public demo", () => {
  type Seen = { method?: string; url?: string; headers: Record<string, unknown>; body: string };
  const seen: Seen[] = [];
  let chain: Chain;
  let behind: string;
  const open: Awaited<ReturnType<typeof startGateway>>[] = [];
  const echo = createServer((request, response) => {
    let body = "";
    request.on("data", (part) => (body += part)).on("end", () => (seen.push({ method: request.method, url: request.url, headers: request.headers, body }), response.end("echo")));
  });
  beforeAll(async () => {
    chain = await startChain();
    await new Promise<void>((resolve) => echo.listen(0, "127.0.0.1", resolve));
    behind = `http://127.0.0.1:${(echo.address() as AddressInfo).port}`;
  }, 60_000);
  afterAll(async () => {
    for (const gateway of open) await gateway.close();
    echo.close();
    chain?.stop();
  });
  const start = async (limits: Partial<typeof LIMITS> = {}, ready = true) => {
    const gateway = await startGateway({ host: "127.0.0.1", port: 0, password: PASSWORD, access: "public", limits });
    open.push(gateway);
    const parts = { web: behind, api: behind, rpc: chain.rpcUrl, wallet, contracts: { register, token } };
    if (ready) gateway.open(parts);
    return { base: `http://127.0.0.1:${gateway.port}`, open: () => gateway.open(parts) };
  };
  const status = async (answer: Promise<Response>) => (await answer).status;
  const post = (body: unknown, headers = {}) => ({ method: "POST", headers: { "content-type": "application/json", ...headers }, body: typeof body === "string" ? body : JSON.stringify(body) });

  it("does not start without a password for the rest", async () => {
    for (const password of [null, "", "short"]) await expect(startGateway({ host: "127.0.0.1", port: 0, password, access: "public" })).rejects.toThrow(/password/);
  });

  it("opens the website and what its pages read, and nothing asks for a password", async () => {
    const { base } = await start();
    for (const path of ["/", "/sandbox", "/receipts", "/_next/static/a.js", "/api/v1/stats", "/api/v1/receipts?limit=5", "/api/v1/receipts/abc-1", "/api/v1/oracle/info", "/api/v1/operators", "/api/openapi.json", "/api/llms.txt", "/api/v1/quote?symbol=A", "/api/v1/dex/liquidity", "/api/v1/wallet/state", "/api/v1/tx/decode", "/healthz"])
      expect(await status(fetch(base + path)), path).toBe(200);
    expect(await status(fetch(`${base}/api/v1/verify`, post({ envelope: {} })))).toBe(200);
    expect(await status(fetch(`${base}/api/v1/normalize`, post({ format: "csv", content: "a,b" })))).toBe(200);
    expect(await status(fetch(base, { headers: basic("me:wrong") })), "a wrong password is a visitor").toBe(200);
    expect((await fetch(base)).headers.get("x-robots-tag")).toContain("noindex");
  });

  it("keeps everything else closed, without a request behind it and without a question for the password", async () => {
    const { base } = await start();
    const before = seen.length;
    const closed: [string, RequestInit?][] = [
      ["/api/mcp", post({})], ["/api/mcp"], ["/api/mcp", { method: "DELETE" }], ["/api"], ["/api/"], ["/api/health"], ["/api/metrics"], ["/api/admin"], ["/api/v1"], ["/api/v1/stats/"], ["/api//v1/stats"], ["/api/v1/receipts/a/b"], ["/api/v1/receipts/..%2f..%2fmcp"], ["/api/v1/%73tats"],
      ["/api/v1/stats", post({})], ["/api/v1/quote", post({})], ["/api/v1/normalize"], ["/api/v1/stats", { method: "OPTIONS" }], ["/api/v1/quote", { method: "HEAD" }], ["/", post({})], ["/sandbox", { method: "PUT" }], ["/_next/image?url=%2Fa.png&w=3840&q=75"],
      ["/api/v1/normalize", post({ format: "json", url: "https://example.com" })], ["/api/v1/normalize", post({ format: "sec-edgar", ticker: "AAPL" })], ["/api/v1/normalize", post({ format: "sec-edgar", cik: "1" })],
      ["/api/v1/normalize", post({ format: "json", content: "{}", url: "https://example.com" })], ["/api/v1/normalize", post('{"content":"a","\\u0075rl":"https://example.com"}')], ["/api/v1/normalize", post([{ content: "a" }])], ["/api/v1/normalize", post("null")],
    ];
    for (const [path, init] of closed) {
      const answer = await fetch(base + path, { redirect: "manual", ...init });
      expect(answer.status, `${init?.method} ${path} ${init?.body}`).toBe(403);
      expect(answer.headers.get("www-authenticate")).toBeNull();
      if (init?.method !== "HEAD") expect(await answer.json()).toMatchObject({ error: { code: "NOT_IN_PUBLIC_DEMO" } });
    }
    expect(await status(fetch(`${base}/api/v1/normalize`, post("{")))).toBe(400);
    expect(await status(fetch(`${base}/api/v1/verify`, post({ a: "x".repeat(130 * 1024) })))).toBe(413);
    expect(seen).toHaveLength(before);
  });

  it("still opens all of it with the password", async () => {
    const { base } = await start({ page: [0, 0], read: [0, 0], call: [0, 0] });
    const headers = basic(`me:${PASSWORD}`);
    for (const [path, init] of [["/", {}], ["/api/mcp", post({})], ["/api/v1/normalize", post({ format: "json", url: "https://example.com" })], ["/api/v1/stats", {}]] as [string, RequestInit][])
      expect(await status(fetch(base + path, { ...init, headers: { ...init.headers, ...headers } })), path).toBe(200);
    expect(JSON.stringify(seen)).not.toMatch(/authorization"/i);
  });

  it("does not become a place to guess the password", async () => {
    const { base } = await start({ guess: [3, 300] });
    const mcp = (password: string) => status(fetch(`${base}/api/mcp`, post({}, basic(`me:${password}`))));
    expect(await mcp(PASSWORD)).toBe(200);
    for (let i = 0; i < 3; i++) expect(await mcp(`wrong ${i}`)).toBe(403);
    expect(await mcp(PASSWORD), "nobody learns that this one was right").toBe(403);
  });

  it("passes on nothing that a visitor says about who they are", async () => {
    const { base } = await start();
    await fetch(`${base}/api/v1/stats`, { headers: { "x-forwarded-for": "6.6.6.6", forwarded: "for=6.6.6.6", "x-forwarded-host": "evil.example", cookie: "a=b", "x-real-ip": "203.0.113.9", "x-canon-nonce": "n" } });
    const { headers } = seen.at(-1) as Seen;
    expect(headers["x-forwarded-for"]).toBe("203.0.113.9");
    expect(Object.keys(headers)).not.toEqual(expect.arrayContaining(["forwarded"]));
    expect(JSON.stringify(headers)).not.toMatch(/6\.6\.6\.6|evil|cookie|nonce/);
  });

  it("limits one visitor and all together, whatever X-Forwarded-For says", async () => {
    const { base } = await start({ read: [3, 5] });
    const at = (ip: string, spoofed: string) => fetch(`${base}/api/v1/stats`, { headers: { "x-real-ip": ip, "x-forwarded-for": spoofed } });
    for (let i = 0; i < 3; i++) expect((await at("203.0.113.1", `9.9.9.${i}`)).status).toBe(200);
    const refused = await at("203.0.113.1", "8.8.8.8");
    expect([refused.status, Number(refused.headers.get("retry-after")) > 0, ((await refused.json()) as any).error.code]).toEqual([429, true, "RATE_LIMITED"]);
    expect([(await at("203.0.113.2", "")).status, (await at("203.0.113.3", "")).status, (await at("203.0.113.4", "")).status]).toEqual([200, 200, 429]);
    const health = (headers = {}) => status(fetch(`${base}/healthz`, { headers }));
    expect([await health({ "x-real-ip": "203.0.113.5" }), await health()], "the hosting service still learns that it runs").toEqual([429, 200]);
  });

  it("pays with the wallet, only for the ticket, only so often, and shows its key to nobody", async () => {
    const { base } = await start({ pay: [2, 40] });
    const buy = async (signer = ticket, more = {}) => {
      const { headers } = await asked(signer, more);
      return fetch(`${base}/api/v1/quote?symbol=A`, { headers });
    };
    expect((await buy()).status).toBe(200);
    const { headers } = seen.at(-1) as Seen;
    expect(decode(headers["payment-signature"] as string).payload.authorization.from).toBe(payer.address);
    expect(headers["x-canon-retrieval-nonce"]).toMatch(/^0x[0-9a-f]{64}$/);
    const before = seen.length;
    expect([(await buy(privateKeyToAccount(generatePrivateKey()))).status, (await buy(ticket, { amount: "50001" })).status]).toEqual([403, 400]);
    expect(seen).toHaveLength(before);
    expect([(await buy()).status, (await buy()).status]).toEqual([200, 429]);
  });

  it("lets a visitor read only what a check of a response needs from the chain", async () => {
    const { base } = await start({ chain: [10, 100] });
    const call = (method: string, params: unknown[] = []) => ({ jsonrpc: "2.0", id: 1, method, params });
    const rpc = (body: unknown, headers = {}) => status(fetch(`${base}/rpc`, post(body, headers)));
    expect(await rpc([call("eth_chainId"), call("eth_blockNumber")])).toBe(200);
    const signed = call("eth_sendRawTransaction", ["0x00"]);
    for (const one of [signed, call("anvil_mine"), call("eth_sendTransaction", [{}]), call("eth_getBalance", [token, "latest"]), call("eth_estimateGas", [{}]), call("web3_clientVersion")]) {
      expect(await rpc(one), one.method).toBe(403);
      expect(await rpc([call("eth_chainId"), one])).toBe(403);
    }
    expect(await rpc(signed, basic(`me:${PASSWORD}`)), "with the password the chain itself answers").toBe(200);
    expect(await rpc(call("anvil_mine"), basic(`me:${PASSWORD}`)), "closed to everybody").toBe(403);
    const problem = (method: string, params: unknown[]) => visitorRpcProblem(call(method, params), { register, token });
    expect(problem("eth_call", [{ to: register, data: "0x01" }, "latest"])).toBeNull();
    expect(problem("eth_getLogs", [{ address: token, topics: [], fromBlock: "0x0", toBlock: "0x1" }])).toBeNull();
    for (const [method, params] of [
      ["eth_call", [{ to: token, data: "0x01" }, "latest"]], ["eth_call", [{ to: register, data: "0x01", from: token }, "latest"]], ["eth_call", [{ data: "0x01" }]], ["eth_call", []], ["eth_call", [{ to: register, data: `0x${"0".repeat(1000)}` }]],
      ["eth_getLogs", [{}]], ["eth_getLogs", [{ address: [register, vault] }]], ["eth_getLogs", [{ address: vault }]], ["eth_getBlockByNumber", ["latest", true]], ["eth_getBlockByNumber", ["latest"]],
    ] as [string, unknown[]][]) expect(problem(method, params), JSON.stringify(params)).not.toBeNull();
    expect(await rpc(Array.from({ length: 21 }, () => call("eth_chainId")))).toBe(403);
    expect(await rpc(Array.from({ length: 9 }, () => call("eth_chainId"))), "each call in a batch counts").toBe(429);
  });

  it("shows that it is starting, and then opens by itself", async () => {
    const { base, open: ready } = await start({}, false);
    const page = await fetch(base, { headers: { accept: "text/html" } });
    expect([page.status, page.headers.get("retry-after"), page.headers.get("cache-control")]).toEqual([503, "3", "no-store"]);
    const text = await page.text();
    expect(text).toContain("KYRO is starting");
    expect(text).toContain('http-equiv="refresh"');
    expect(await status(fetch(`${base}/healthz`)), "not healthy before it is ready").toBe(503);
    expect(await (await fetch(`${base}/api/v1/stats`)).json()).toMatchObject({ error: { code: "STARTING" } });
    ready();
    expect([await status(fetch(base)), await status(fetch(`${base}/healthz`))]).toEqual([200, 200]);
  });
});
