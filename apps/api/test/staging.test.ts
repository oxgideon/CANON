// The door of the staging stack: what gets through to the test chain, and who gets in.
import { createServer } from "node:http";
import type { AddressInfo } from "node:net";
import { type Hex, createPublicClient, createWalletClient, defineChain, http, parseEther } from "viem";
import { generatePrivateKey, privateKeyToAccount } from "viem/accounts";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { type Chain, accounts, startChain } from "./harness.js";
import { RPC_METHODS, isAllowed, rpcProblem, startGateway } from "./staging-gateway.js";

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
