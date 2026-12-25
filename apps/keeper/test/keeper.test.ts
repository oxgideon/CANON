import type { AddressInfo } from "node:net";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { loadSettings } from "../src/config.js";
import { createKeeperServer } from "../src/server.js";

// What the keepers record and refuse, with real databases and a local chain, is in apps/api/test/witness.
const key = `0x${"1".repeat(64)}`;
const other = `0x${"2".repeat(64)}`;
const base: Record<string, string> = {
  NODE_ENV: "test", KEEPER_NUMBER: "1", KEEPER_DATABASE_URL: "postgres://service@one.test/keeper", KEEPER_PEER_URL: "https://keeper.two.test", OPERATOR_LIST: `1:${key}`,
  KEEPER_RPC_URL: "https://rpc.one.test", KEEPER_PRIVATE_KEY: key, PUBLISHER_PRIVATE_KEY: other,
};
const { KEEPER_PRIVATE_KEY: _, ...withoutKey } = base;
const { PUBLISHER_PRIVATE_KEY: __, ...second } = { ...base, KEEPER_NUMBER: "2" } as Record<string, string>;
const production = { ...withoutKey, NODE_ENV: "production", KEEPER_SIGNER_URL: "https://signer.test", KEEPER_SIGNER_TOKEN: "signer" };

describe("the settings of a keeper", () => {
  it("reads them", () => {
    expect(loadSettings(base)).toMatchObject({ production: false, number: 1, host: "127.0.0.1", port: 4201, key, signer: null, publisherKey: other, confirmations: 10, pin: { version: 1 }, chain: { rpcUrl: "https://rpc.one.test" } });
    expect(loadSettings(second)).toMatchObject({ number: 2, port: 4202, publisherKey: null });
    expect(loadSettings(production)).toMatchObject({ production: true, key: null, signer: { url: "https://signer.test", token: "signer" } });
  });

  it.each([
    ["KEEPER_NUMBER", undefined], ["KEEPER_NUMBER", "3"], ["KEEPER_DATABASE_URL", undefined], ["KEEPER_DATABASE_URL", "mysql://x"], ["KEEPER_PEER_URL", undefined], ["KEEPER_PEER_URL", "x"], ["OPERATOR_LIST", undefined], ["OPERATOR_LIST", "1"],
    ["KEEPER_RPC_URL", undefined], ["KEEPER_PORT", "http"], ["X402_CONFIRMATIONS", "0"], ["KEEPER_PRIVATE_KEY", "0x12"], ["KEEPER_PRIVATE_KEY", undefined], ["KEEPER_SIGNER_URL", "https://signer.test"], ["PUBLISHER_PRIVATE_KEY", undefined], ["PUBLISHER_PRIVATE_KEY", key],
  ])("refuses %s=%s", (name, value) => {
    expect(() => loadSettings({ ...base, [name]: value })).toThrow(new RegExp(name));
  });

  it("lets only the first keeper publish", () => expect(() => loadSettings({ ...second, PUBLISHER_PRIVATE_KEY: other })).toThrow(/belongs to the first keeper/));

  it("refuses in production what would let one program make a response count, and plain http", () => {
    for (const name of ["ORACLE_PRIVATE_KEY", "HISTORY_PRIVATE_KEY", "HISTORY_SIGNER_URL", "CHECKER_PRIVATE_KEY", "CHECKER_SIGNER_URL", "X402_FACILITATOR_PRIVATE_KEY", "WITNESS_DATABASE_URL", "WITNESS_CHECKER_URL", "DATABASE_URL"])
      expect(() => loadSettings({ ...production, [name]: "x" }), name).toThrow(new RegExp(`${name}: belongs to the API or the checker`));
    expect(() => loadSettings({ ...withoutKey, NODE_ENV: "production", KEEPER_PRIVATE_KEY: key })).toThrow(/refused in production/);
    for (const name of ["KEEPER_SIGNER_URL", "KEEPER_PEER_URL", "KEEPER_RPC_URL"]) expect(() => loadSettings({ ...production, [name]: "http://plain.test" }), name).toThrow(/https/);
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

describe("what a keeper answers to", () => {
  const seen: [string, unknown[]][] = [];
  const says = (name: string) => async (...args: unknown[]) => (seen.push([name, args]), { ok: true, name });
  const keeper = {
    state: async () => ({ seq: 1, frozen: null }), lists: async () => [], entries: says("entries"), text: async () => "sealed", archive: async () => null, ...Object.fromEntries(["recorded", "refundReceipt", "respond", "list", "refund", "unreadable", "checkpoint", "reopen"].map((name) => [name, says(name)])),
    freeze: async () => Promise.reject(new Error("secret detail")),
  };
  const server = createKeeperServer(keeper as never);
  let url = "";
  beforeAll(async () => {
    await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
    url = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  });
  afterAll(() => void server.close());
  const ask = async (path: string, body?: unknown) => {
    const response = await fetch(url + path, body === undefined ? {} : { method: "POST", body: typeof body === "string" ? body : JSON.stringify(body) });
    return { status: response.status, text: await response.text() };
  };

  it("shows everyone its journal, and texts that only the payer can open", async () => {
    expect(JSON.parse((await ask("/health")).text)).toEqual({ status: "ok" });
    expect(JSON.parse((await ask(`/text/${key}`)).text)).toEqual({ sealed: "sealed" });
    for (const [asked, is] of [["", 0], ["5", 5], ["-5", 0], ["x", 0], ["1e99", Number.MAX_SAFE_INTEGER]] as const) {
      await ask(`/entries?after=${asked}`);
      expect(seen.pop(), asked).toEqual(["entries", [is]]);
    }
  });

  it("does only what it knows, and only if it can read it", async () => {
    for (const path of ["/", "/text/x", "/archive/0x12", "/response", "/append", "/publish"]) expect(await ask(path), path).toMatchObject({ status: 404 });
    for (const path of ["/append", "/archive", "/state", "/list/x"]) expect(await ask(path, {}), path).toMatchObject({ status: 404 });
    for (const body of ["", "{", "[]", "null", "1"]) for (const path of ["/response", "/refund", "/recorded"]) expect(await ask(path, body), `${path} ${body}`).toMatchObject({ status: 400 });
    for (const payment of [undefined, 1, "0x12", `${key}0`]) for (const path of ["/recorded", "/refund-receipt"]) expect(await ask(path, { payment }), String(payment)).toMatchObject({ status: 400 });
    expect(seen).toEqual([]);
    expect(await ask("/recorded", { payment: key })).toMatchObject({ status: 200 });
    expect(await ask("/response", { bundle: { a: 1 }, sealed: "s", more: 1 })).toMatchObject({ status: 200 });
    expect(seen.splice(0)).toEqual([["recorded", [key]], ["respond", [{ a: 1 }, "s"]]]);
    // No detail of what went wrong gets out.
    expect(await ask("/freeze", {})).toEqual({ status: 500, text: '{"error":"failed"}' });
  });
});
