import { type Address, erc20Abi, hexToString, parseAbi, zeroAddress } from "viem";
import { CanonError } from "../errors.js";
import { type ChainContext, optionalRead } from "./config.js";

export interface TokenInfo {
  address: Address;
  symbol: string | null;
  name: string | null;
  decimals: number;
}

const bytes32Abi = parseAbi(["function symbol() view returns (bytes32)", "function name() view returns (bytes32)"]);

/** Metadata never changes for a given token, so successful reads are kept for the life of the process. */
const cache = new WeakMap<ChainContext, Map<string, TokenInfo>>();

/** Token names are chosen by whoever deployed the token, so control characters and long text are removed. */
const clean = (text: string | null) => text?.replace(/[\p{Cc}\p{Cf}\p{Cs}]/gu, "").trim().slice(0, 64) || null;

export async function tokenInfo(chain: ChainContext, address: Address): Promise<TokenInfo | null> {
  if (address === zeroAddress) return { address, symbol: "ETH", name: "Ether", decimals: 18 };
  let known = cache.get(chain);
  if (!known) cache.set(chain, (known = new Map()));
  const hit = known.get(address);
  if (hit) return hit;
  const read = async (functionName: "symbol" | "name") => {
    const text = await optionalRead(chain.client.readContract({ address, abi: erc20Abi, functionName }));
    if (text !== null) return clean(text);
    // Some early tokens return bytes32 instead of string.
    const raw = await optionalRead(chain.client.readContract({ address, abi: bytes32Abi, functionName }));
    return raw === null ? null : clean(hexToString(raw, { size: 32 }));
  };
  const [decimals, symbol, name] = await Promise.all([
    optionalRead(chain.client.readContract({ address, abi: erc20Abi, functionName: "decimals" })),
    read("symbol"),
    read("name"),
  ]);
  if (decimals === null) return null;
  const info = { address, symbol, name, decimals };
  if (known.size > 5000) known.clear();
  known.set(address, info);
  return info;
}

export async function requireToken(chain: ChainContext, address: Address): Promise<TokenInfo> {
  const info = await tokenInfo(chain, address);
  if (!info) throw new CanonError("NOT_FOUND", `${address} is not an ERC-20 token on Robinhood Chain`);
  return info;
}
