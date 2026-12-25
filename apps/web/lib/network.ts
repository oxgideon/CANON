import type { Hex } from "viem";

/** The real chain, on which a signed payment moves real USDG. */
export const MAINNET_ID = 4663;
const MAINNET_RPC = "https://rpc.mainnet.chain.robinhood.com";

export interface Network {
  chainId: number;
  rpcUrl: string;
  /** Shows the banner. Always so on another chain than the real one. */
  test: boolean;
  /** A shared wallet with worthless test tokens, whose key every visitor can read. Never on the real chain. */
  walletKey: Hex | null;
  /** The token that the DEX form is filled in with. */
  sampleToken: string | null;
}
interface Settings { chainId?: string; rpcUrl?: string; test?: string; walletKey?: string; sampleToken?: string }

/** Refuses settings that could mix up a test environment with the real chain. */
export function networkOf(set: Settings): Network {
  const chainId = Number(set.chainId || MAINNET_ID);
  if (!Number.isSafeInteger(chainId) || chainId < 1) throw new Error("NEXT_PUBLIC_CHAIN_ID must be a chain ID");
  const other = chainId !== MAINNET_ID;
  if (other && (!set.rpcUrl || set.rpcUrl === MAINNET_RPC)) throw new Error("NEXT_PUBLIC_CHAIN_ID is a test chain, so NEXT_PUBLIC_RPC_URL has to be its own provider");
  if (set.walletKey && !other) throw new Error("NEXT_PUBLIC_TEST_WALLET_KEY is refused on the real chain: every visitor can read it");
  if (set.walletKey && !/^0x[0-9a-fA-F]{64}$/.test(set.walletKey)) throw new Error("NEXT_PUBLIC_TEST_WALLET_KEY must be a private key");
  return { chainId, rpcUrl: set.rpcUrl || MAINNET_RPC, test: other || set.test === "true", walletKey: (set.walletKey || null) as Hex | null, sampleToken: set.sampleToken || null };
}

// Next.js puts these in at build time, and only if they are written out in full.
export const NETWORK = networkOf({
  chainId: process.env.NEXT_PUBLIC_CHAIN_ID, rpcUrl: process.env.NEXT_PUBLIC_RPC_URL, test: process.env.NEXT_PUBLIC_TEST_ENVIRONMENT,
  walletKey: process.env.NEXT_PUBLIC_TEST_WALLET_KEY, sampleToken: process.env.NEXT_PUBLIC_TEST_TOKEN,
});
