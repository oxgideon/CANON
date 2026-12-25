import { describe, expect, it } from "vitest";
import { networkOf } from "../lib/network";

const KEY = `0x${"ab".repeat(32)}`;
const TEST = { chainId: "846630999", rpcUrl: "https://staging.test/rpc" };

describe("which chain the website is for", () => {
  it("is Robinhood Chain without settings, with no banner and no wallet of its own", () => {
    expect(networkOf({})).toEqual({ chainId: 4663, rpcUrl: "https://rpc.mainnet.chain.robinhood.com", test: false, walletKey: null, sampleToken: null });
    expect(networkOf({ test: "true" })).toMatchObject({ chainId: 4663, test: true, walletKey: null });
  });
  it("always shows the banner on another chain, and never asks the real one about it", () => {
    expect(networkOf({ ...TEST, walletKey: KEY })).toMatchObject({ chainId: 846630999, rpcUrl: TEST.rpcUrl, test: true, walletKey: KEY });
    expect(networkOf({ ...TEST, test: "false" }).test).toBe(true);
    expect(() => networkOf({ chainId: TEST.chainId })).toThrow(/its own provider/);
    expect(() => networkOf({ ...TEST, rpcUrl: "https://rpc.mainnet.chain.robinhood.com" })).toThrow(/its own provider/);
  });
  it("refuses a wallet key on the real chain, and settings that make no sense", () => {
    expect(() => networkOf({ walletKey: KEY })).toThrow(/refused on the real chain/);
    expect(() => networkOf({ chainId: "4663", walletKey: KEY })).toThrow(/refused on the real chain/);
    expect(() => networkOf({ ...TEST, walletKey: "0x12" })).toThrow(/must be a private key/);
    for (const chainId of ["x", "-1", "1.5"]) expect(() => networkOf({ ...TEST, chainId })).toThrow(/must be a chain ID/);
  });
});
