import { type Address, erc20Abi, getAddress, isAddress } from "viem";
import { z } from "zod";
import { amountFromUnits } from "../decimal.js";
import { assessFreshness } from "../envelope.js";
import type { HandlerResult } from "../normalize/index.js";
import { type ChainContext, chainSource, optionalRead, rpc, takeSnapshot } from "./config.js";
import { tokenInfo } from "./tokens.js";

export const addressInput = z
  .string()
  .refine((value) => isAddress(value), "Expected a valid address (check the checksum capitalization)")
  .transform((value) => getAddress(value));

/** Accepts an array, or the comma-separated form used in query strings. */
export const addressList = z
  .union([z.array(z.string()), z.string().transform((s) => s.split(",").map((part) => part.trim()).filter(Boolean))])
  .pipe(z.array(addressInput).max(25))
  .transform((list) => [...new Set(list)]);

export const walletInput = z.strictObject({
  address: addressInput.describe("Wallet or contract address"),
  tokens: addressList.default([]).describe("Extra ERC-20 addresses to read, at most 25 (comma-separated over REST)"),
});
export type WalletInput = z.infer<typeof walletInput>;

const MAX_BLOCK_AGE_SECONDS = 120;

export async function readWallet(chain: ChainContext, input: WalletInput): Promise<HandlerResult> {
  const { client, config } = chain;
  const snapshot = await takeSnapshot(chain);
  const { blockNumber } = snapshot;
  const addresses: Address[] = [...new Set([config.usdg, config.weth, ...Object.values(config.equities).map((e) => e.token), ...input.tokens].map((a) => getAddress(a)))];
  const requested = new Set<string>([getAddress(config.usdg), ...input.tokens]);

  const [native, nonce, code, tokens] = await Promise.all([
    rpc(client.getBalance({ address: input.address, blockNumber })),
    rpc(client.getTransactionCount({ address: input.address, blockNumber })),
    rpc(client.getCode({ address: input.address, blockNumber })),
    Promise.all(
      addresses.map(async (address) => {
        const [info, balance] = await Promise.all([
          tokenInfo(chain, address),
          optionalRead(client.readContract({ address, abi: erc20Abi, functionName: "balanceOf", args: [input.address], blockNumber })),
        ]);
        if (!info || balance === null)
          return requested.has(address) ? { address, status: "not_a_token", symbol: null, name: null, balance: null } : null;
        // Tokens the caller did not name are listed only when held.
        if (balance === 0n && !requested.has(address)) return null;
        return { address, status: "ok", symbol: info.symbol, name: info.name, balance: amountFromUnits(balance, info.decimals) };
      }),
    ),
  ]);

  // EIP-7702 delegated wallets have code but are still controlled by a key.
  const delegated = code?.startsWith("0xef0100") ? getAddress(`0x${code.slice(8)}`) : null;
  return {
    request: { ...input },
    data: {
      address: input.address,
      accountType: delegated ? "delegated_wallet" : code && code !== "0x" ? "contract" : "wallet",
      delegatedTo: delegated,
      transactionCount: nonce,
      native: { symbol: "ETH", balance: amountFromUnits(native, 18) },
      tokens: tokens.filter((token) => token !== null),
      tokenCoverage: "USDG, WETH, configured Stock Tokens and requested tokens; other holdings are not listed",
      blockNumber: blockNumber.toString(),
      explorerUrl: `${config.explorerUrl}/address/${input.address}`,
    },
    sources: [chainSource(snapshot, `${config.explorerUrl}/address/${input.address}`)],
    freshness: assessFreshness(snapshot.observedAt, MAX_BLOCK_AGE_SECONDS, new Date()),
  };
}
