// The website that was built before the start: what is put into it, and what the chain still knows with its history kept short.
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { parseAbiItem } from "viem";
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { type Chain, USDG, accounts, startChain } from "./harness.js";
import { KEEP_STATES, STAGING_CHAIN_ID, type Site, checkLengths, fillIn, websiteEnv } from "./staging-website.js";

const URL_NOW = "https://kyro-staging.up.railway.app";
const SITE: Site = {
  NEXT_PUBLIC_CANON_SIGNER: `0x${"a1".repeat(20)}`, NEXT_PUBLIC_OPERATOR_LIST: `1:0x${"b2".repeat(32)}`, NEXT_PUBLIC_CANON_VAULT: `0x${"c3".repeat(20)}`,
  NEXT_PUBLIC_TEST_WALLET_KEY: `0x${"d4".repeat(32)}`, NEXT_PUBLIC_TEST_TOKEN: `0x${"e5".repeat(20)}`,
};
/** Taken from the source, so that the test does not have to be told. */
const source = readFileSync(new URL("./staging-website.ts", import.meta.url), "utf8");
const STAND_IN_URL = /STAND_IN_URL = "(.*)"/.exec(source)![1] as string;

describe("the website that is built before the start", () => {
  let base: string;
  let from: string;
  let to: string;
  let standIns: Site;
  const picture = Buffer.from(Array.from({ length: 256 }, (_, i) => i));
  beforeAll(async () => {
    const { createHash } = await import("node:crypto");
    const hex = (name: string, length: number) => `0x${createHash("sha256").update(`stand-in for ${name}`).digest("hex").slice(0, length)}`;
    standIns = { NEXT_PUBLIC_CANON_SIGNER: hex("signer", 40), NEXT_PUBLIC_OPERATOR_LIST: `1:${hex("list", 64)}`, NEXT_PUBLIC_CANON_VAULT: hex("vault", 40), NEXT_PUBLIC_TEST_WALLET_KEY: hex("wallet", 64), NEXT_PUBLIC_TEST_TOKEN: hex("token", 40) };
  });
  beforeEach(() => {
    base = mkdtempSync(join(tmpdir(), "canon-website-"));
    [from, to] = [join(base, "from"), join(base, "to")];
    mkdirSync(join(from, "static"), { recursive: true });
    writeFileSync(join(from, "static/a.js"), `const u="${STAND_IN_URL}/api",v=${JSON.stringify(Object.values(standIns))},again="${STAND_IN_URL}/rpc"`);
    writeFileSync(join(from, "picture.png"), picture);
    return () => rmSync(base, { recursive: true, force: true });
  });

  it("puts this start's address and keys in everywhere, and changes nothing else", () => {
    const before = readFileSync(join(from, "static/a.js"), "utf8");
    mkdirSync(to);
    writeFileSync(join(to, "old.js"), "from the start before");
    fillIn(from, to, URL_NOW, SITE);
    expect(readFileSync(join(to, "static/a.js"), "utf8")).toBe(`const u="${URL_NOW}/api",v=${JSON.stringify(Object.values(SITE))},again="${URL_NOW}/rpc"`);
    expect(readFileSync(join(to, "picture.png")).equals(picture)).toBe(true);
    expect(readFileSync(join(from, "static/a.js"), "utf8")).toBe(before);
    expect(() => readFileSync(join(to, "old.js"))).toThrow();
  });

  it("refuses a setting that is missing or that is more than a value", () => {
    for (const wrong of ["", undefined, '0x1";alert(1)//', "0x1</script>", "a b", "`${x}`"]) expect(() => fillIn(from, to, URL_NOW, { ...SITE, NEXT_PUBLIC_TEST_TOKEN: wrong as string }), String(wrong)).toThrow(/setting/);
    expect(() => fillIn(from, to, "https://x.example/'", SITE)).toThrow(/setting/);
  });

  it("refuses a website in which a stand-in is missing, or is written so that it would stay", () => {
    writeFileSync(join(from, "static/b.js"), standIns.NEXT_PUBLIC_CANON_VAULT.toUpperCase());
    expect(() => fillIn(from, to, URL_NOW, SITE)).toThrow(/still in/);
    rmSync(join(from, "static/b.js"));
    writeFileSync(join(from, "static/a.js"), STAND_IN_URL);
    expect(() => fillIn(from, to, URL_NOW, SITE)).toThrow(/does not have all/);
  });

  it("refuses the address in a text whose length React has written down", () => {
    const long = (text: string) => `1:"x"\n2:T${text.length.toString(16)},${text}3:"${STAND_IN_URL}"`;
    writeFileSync(join(from, "ok.rsc"), long("x".repeat(1100)));
    expect(() => checkLengths(from)).not.toThrow();
    writeFileSync(join(from, "bad.rsc"), long(`${"x".repeat(1100)}${STAND_IN_URL}`));
    expect(() => checkLengths(from)).toThrow(/bad\.rsc/);
  });

  it("is told only what every visitor may read, and always the test chain", () => {
    process.env.STAGING_PASSWORD = "a shared: password";
    try {
      const env = websiteEnv(URL_NOW, SITE);
      expect(Object.keys(env).filter((name) => !name.startsWith("NEXT_PUBLIC_")).sort()).toEqual(["HOME", "NEXT_TELEMETRY_DISABLED", "NODE_ENV", "PATH"]);
      expect(JSON.stringify(env)).not.toContain("a shared");
      expect(env).toMatchObject({ NEXT_PUBLIC_CHAIN_ID: "846630999", NEXT_PUBLIC_RPC_URL: `${URL_NOW}/rpc`, NEXT_PUBLIC_API_URL: `${URL_NOW}/api` });
      expect([4663, 46630]).not.toContain(STAGING_CHAIN_ID);
    } finally {
      delete process.env.STAGING_PASSWORD;
    }
  });
});

describe("the test chain with a short history", () => {
  let chain: Chain;
  beforeAll(async () => void (chain = await startChain(undefined, KEEP_STATES)), 60_000);
  afterAll(() => chain?.stop());

  it("still proves a payment that is a day old, and reads what is recent", async () => {
    const { test } = chain;
    const paid = await chain.send("MockUSDG", "MockUSDG", USDG, "transfer", [chain.vault, 5_000n], accounts.payer);
    const block = await test.getBlock({ blockNumber: paid.blockNumber });
    for (let i = 0; i < 2880; i++) await test.mine({ blocks: 1 });
    expect(await test.getTransactionReceipt({ hash: paid.transactionHash })).toEqual(paid);
    expect((await test.getBlock({ blockNumber: paid.blockNumber })).hash).toBe(block.hash);
    const event = parseAbiItem("event Transfer(address indexed from, address indexed to, uint256 value)");
    expect(await test.getLogs({ address: USDG, event, args: { to: chain.vault }, fromBlock: 0n })).toMatchObject([{ transactionHash: paid.transactionHash, args: { value: 5_000n } }]);
    const head = await test.getBlockNumber({ cacheTime: 0 });
    for (const back of [0n, 2n, 50n, BigInt(KEEP_STATES)]) expect(await test.getBalance({ address: accounts.payer.address, blockNumber: head - back }), String(back)).toBeGreaterThan(0n);
  }, 120_000);
});
