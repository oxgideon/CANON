import type { AddressInfo } from "node:net";
import { request } from "node:http";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { loadSettings } from "../src/config.js";
import { createCheckerServer } from "../src/server.js";

const key = `0x${"1".repeat(64)}`;
const base: Record<string, string> = {
  NODE_ENV: "test", CHECKER_TOKEN: "t".repeat(32), WITNESS_CHECKER_URL: "postgres://checker@w.test/canon", OPERATOR_LIST: `1:${key}`,
  CHECKER_RPC_URL: "https://one.test", CHECKER_RPC_URL_SECOND: "https://two.test", RESPONSE_SIGNER: `0x${"Ab".repeat(20)}`, CHECKER_PRIVATE_KEY: key,
};
const { CHECKER_PRIVATE_KEY: _, ...withoutKey } = base;
const production = { ...withoutKey, NODE_ENV: "production", CHECKER_SIGNER_URL: "https://signer.test", CHECKER_SIGNER_TOKEN: "signer", KEEPER_URLS: "https://keeper.one.test,https://keeper.two.test" };

describe("the settings of the payment checker", () => {
  it("reads them", () => {
    expect(loadSettings(base)).toMatchObject({ production: false, host: "127.0.0.1", port: 4100, key, signer: null, confirmations: 10, responseSigner: `0x${"ab".repeat(20)}`, pin: { version: 1 } });
    expect(loadSettings(production)).toMatchObject({ production: true, key: null, signer: { url: "https://signer.test", token: "signer" } });
    expect(loadSettings(base).chains.map(({ rpcUrl }) => rpcUrl)).toEqual(["https://one.test", "https://two.test"]);
  });

  it.each([
    ["CHECKER_TOKEN", undefined], ["CHECKER_TOKEN", "short"], ["WITNESS_CHECKER_URL", undefined], ["WITNESS_CHECKER_URL", "mysql://x"], ["OPERATOR_LIST", undefined], ["OPERATOR_LIST", "1"],
    ["CHECKER_RPC_URL", undefined], ["CHECKER_RPC_URL_SECOND", undefined], ["CHECKER_RPC_URL_SECOND", "https://one.test/other-path"], ["RESPONSE_SIGNER", undefined], ["RESPONSE_SIGNER", "0x12"],
    ["CHECKER_PORT", "http"], ["X402_CONFIRMATIONS", "0"], ["CHECKER_PRIVATE_KEY", "0x12"], ["CHECKER_PRIVATE_KEY", undefined], ["CHECKER_SIGNER_URL", "https://signer.test"],
  ])("refuses %s=%s", (name, value) => {
    expect(() => loadSettings({ ...base, [name]: value })).toThrow(new RegExp(name));
  });

  it("refuses in production what would let one program decide alone, and plain http", () => {
    for (const name of ["ORACLE_PRIVATE_KEY", "HISTORY_PRIVATE_KEY", "HISTORY_SIGNER_URL", "X402_FACILITATOR_PRIVATE_KEY", "WITNESS_DATABASE_URL", "DATABASE_URL"]) expect(() => loadSettings({ ...production, [name]: "x" }), name).toThrow(new RegExp(`${name}: belongs to the API`));
    expect(() => loadSettings({ ...withoutKey, NODE_ENV: "production", CHECKER_PRIVATE_KEY: key })).toThrow(/refused in production/);
    for (const name of ["CHECKER_SIGNER_URL", "CHECKER_RPC_URL", "CHECKER_RPC_URL_SECOND"]) expect(() => loadSettings({ ...production, [name]: "http://plain.test" }), name).toThrow(/https/);
    for (const urls of [undefined, "http://plain.test,https://keeper.two.test", "https://keeper.one.test"]) expect(() => loadSettings({ ...production, KEEPER_URLS: urls }), String(urls)).toThrow(/KEEPER_URLS/);
  });

  it("never prints a value", () => {
    const secret = "not-to-be-printed";
    for (const name of Object.keys(base))
      try {
        loadSettings({ ...base, [name]: secret });
      } catch (error) {
        expect(String(error)).not.toContain(secret);
      }
  });
});

describe("what the payment checker answers to", () => {
  const seen: unknown[] = [];
  const checker = {
    status: "active",
    confirm: async (k: string, text: unknown) => (seen.push(["confirm", k, text]), { done: true as const }),
    release: async (asked: unknown) => (seen.push(["release", asked]), { done: false as const }),
    reopen: async (agreed: unknown) => (seen.push(["reopen", agreed]), { done: false as const }),
    late: async (asked: unknown) => {
      seen.push(["late", asked]);
      throw new Error("secret detail");
    },
  };
  const server = createCheckerServer(checker as never, base.CHECKER_TOKEN as string);
  let url = "";
  beforeAll(async () => {
    await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
    url = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  });
  afterAll(() => void server.close());
  const ask = async (path: string, body?: unknown, token: string | null = base.CHECKER_TOKEN as string, method = "POST") => {
    const response = await fetch(url + path, { method, headers: token === null ? {} : { authorization: `Bearer ${token}` }, ...(body !== undefined && { body: typeof body === "string" ? body : JSON.stringify(body) }) });
    return { status: response.status, text: await response.text() };
  };

  it("does nothing for anyone without the token", async () => {
    for (const token of [null, "", "x", "t".repeat(31), "t".repeat(33), "T".repeat(32)]) expect(await ask("/confirm", { key: "k" }, token)).toMatchObject({ status: 401 });
    expect(seen).toEqual([]);
  });

  it("takes from anyone what two operators signed, up to a size, and from the API what it wants released", async () => {
    expect(await ask("/reopen", { approval: 1 }, null)).toEqual({ status: 200, text: '{"done":false}' });
    expect(seen.splice(0)).toEqual([["reopen", { approval: 1 }]]);
    expect((await ask("/reopen", { more: "x".repeat(1_100_000) }, null).catch(() => ({ status: 500 }))).status).toBe(500);
    const word = `0x${"1".repeat(64)}`;
    const asked = { key: "k", proposal: { seq: 1, payment: word }, apiSignature: "0x", text: "t", sealed: "s", binding: { api: "a", deployment: "d", epoch: "e" }, secret: word };
    expect(await ask("/release", asked, null)).toMatchObject({ status: 401 });
    for (const change of [{ secret: "0x12" }, { text: undefined }, { more: 1 }, { binding: { api: "a" } }, { proposal: { seq: {} } }]) expect(await ask("/release", { ...asked, ...change }), JSON.stringify(change)).toMatchObject({ status: 400 });
    expect(seen).toEqual([]);
    expect(await ask("/release", asked)).toMatchObject({ status: 200 });
    expect(seen.splice(0)).toEqual([["release", asked]]);
  });

  it("answers only what it knows, and only if it can read it", async () => {
    expect(await ask("/confirm", { key: "k", text: "{}" })).toEqual({ status: 200, text: '{"done":true}' });
    expect(seen).toEqual([["confirm", "k", { text: "{}" }]]);
    for (const [path, body] of [["/confirm", {}], ["/confirm", "{"], ["/confirm", ""], ["/confirm", { key: 1 }], ["/confirm", { key: "k", seq: 5 }], ["/confirm", { key: "k".repeat(301) }], ["/late", { key: "k" }], ["/late", { key: "k", validBefore: "1", terms: "" }], ["/late", { key: "k", validBefore: -1, terms: "" }]] as const) expect(await ask(path, body), JSON.stringify(body)).toMatchObject({ status: 400 });
    for (const path of ["/", "/fact", "/confirm/x", "/confirm?x=1"]) expect(await ask(path, { key: "k" }), path).toMatchObject({ status: 404 });
    expect(await ask("/confirm", undefined, base.CHECKER_TOKEN, "GET")).toMatchObject({ status: 404 });
    expect(seen).toHaveLength(1);
  });

  it("does not say why something failed, and goes on", async () => {
    const answer = await ask("/late", { key: "k", validBefore: 1, terms: "t" });
    expect(answer).toMatchObject({ status: 500 });
    expect(answer.text).not.toContain("secret");
    expect(await ask("/confirm", { key: "k" })).toMatchObject({ status: 200 });
  });

  it("does not read without end", async () => {
    const status = await new Promise((resolve) => {
      const sent = request(`${url}/confirm`, { method: "POST", headers: { authorization: `Bearer ${base.CHECKER_TOKEN}` } }, (response) => (response.resume(), resolve(response.statusCode)));
      sent.on("error", () => resolve("cut off"));
      const chunk = Buffer.alloc(1024 * 1024, 97);
      let n = 0;
      const more = () => {
        while (n++ < 34) if (!sent.write(chunk)) return void sent.once("drain", more);
        sent.end();
      };
      more();
    });
    expect([400, "cut off"]).toContain(status);
  });

  it("says whether it works, to anyone, and nothing else", async () => {
    expect(await ask("/health", undefined, null, "GET")).toEqual({ status: 200, text: '{"status":"ok"}' });
    checker.status = "stopped: the witness no longer has the history";
    expect(await ask("/health", undefined, null, "GET")).toEqual({ status: 503, text: '{"status":"unavailable"}' });
    checker.status = "active";
  });
});
