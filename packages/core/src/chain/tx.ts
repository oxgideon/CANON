import { type Abi, type Address, type Hex, decodeEventLog, decodeFunctionData, erc20Abi, erc721Abi, getAddress, parseAbi } from "viem";
import { z } from "zod";
import { amountFromUnits } from "../decimal.js";
import { assessFreshness } from "../envelope.js";
import { CanonError } from "../errors.js";
import type { HandlerResult } from "../normalize/index.js";
import { type ChainContext, chainSource, rpc, takeSnapshot } from "./config.js";
import { tokenInfo } from "./tokens.js";

export const txInput = z.strictObject({
  hash: z.string().regex(/^0x[0-9a-fA-F]{64}$/, "Expected a 32-byte transaction hash").transform((h) => h.toLowerCase() as Hex)
    .describe("Transaction hash"),
});
export type TxInput = z.infer<typeof txInput>;

const functions = parseAbi([
  "function transfer(address to, uint256 value)",
  "function approve(address spender, uint256 value)",
  "function transferFrom(address from, address to, uint256 value)",
  "function permit(address owner, address spender, uint256 value, uint256 deadline, uint8 v, bytes32 r, bytes32 s)",
  "function transferWithAuthorization(address from, address to, uint256 value, uint256 validAfter, uint256 validBefore, bytes32 nonce, uint8 v, bytes32 r, bytes32 s)",
  "function transferWithAuthorization(address from, address to, uint256 value, uint256 validAfter, uint256 validBefore, bytes32 nonce, bytes signature)",
  "function deposit()",
  "function withdraw(uint256 amount)",
  "function multicall(bytes[] data)",
  "function multicall(uint256 deadline, bytes[] data)",
  "function execute(bytes commands, bytes[] inputs, uint256 deadline)",
  "function execute(bytes commands, bytes[] inputs)",
  "function exactInputSingle((address tokenIn, address tokenOut, uint24 fee, address recipient, uint256 amountIn, uint256 amountOutMinimum, uint160 sqrtPriceLimitX96) params)",
  "function exactInput((bytes path, address recipient, uint256 amountIn, uint256 amountOutMinimum) params)",
  "function exactOutputSingle((address tokenIn, address tokenOut, uint24 fee, address recipient, uint256 amountOut, uint256 amountInMaximum, uint160 sqrtPriceLimitX96) params)",
  "function swapExactTokensForTokens(uint256 amountIn, uint256 amountOutMin, address[] path, address to)",
  "function swapExactTokensForTokens(uint256 amountIn, uint256 amountOutMin, address[] path, address to, uint256 deadline)",
  "function swapExactETHForTokens(uint256 amountOutMin, address[] path, address to, uint256 deadline)",
  "function swapExactTokensForETH(uint256 amountIn, uint256 amountOutMin, address[] path, address to, uint256 deadline)",
  "function stake(uint256 amount)",
  "function requestUnstake(uint256 amount)",
  "function commitCheckpoint(bytes32 root, uint64 leafCount, uint64 periodStart, uint64 periodEnd)",
  "function routeFees()",
]);

const events = parseAbi([
  "event Approval(address indexed owner, address indexed spender, uint256 value)",
  "event AuthorizationUsed(address indexed authorizer, bytes32 indexed nonce)",
  "event Deposit(address indexed dst, uint256 wad)",
  "event Withdrawal(address indexed src, uint256 wad)",
  "event Swap(address indexed sender, uint256 amount0In, uint256 amount1In, uint256 amount0Out, uint256 amount1Out, address indexed to)",
  "event Swap(address indexed sender, address indexed recipient, int256 amount0, int256 amount1, uint160 sqrtPriceX96, uint128 liquidity, int24 tick)",
  "event Swap(bytes32 indexed id, address indexed sender, int128 amount0, int128 amount1, uint160 sqrtPriceX96, uint128 liquidity, int24 tick, uint24 fee)",
  "event Sync(uint112 reserve0, uint112 reserve1)",
  "event CheckpointCommitted(uint256 indexed id, bytes32 indexed root, address indexed committer, uint64 leafCount, uint64 periodStart, uint64 periodEnd)",
  "event FeesRouted(address indexed caller, uint256 amount)",
]);

/** bigint has no JSON form, and small and large integers should look the same to a consumer. */
function plain(value: unknown): unknown {
  if (typeof value === "bigint" || typeof value === "number") return value.toString();
  if (Array.isArray(value)) return value.map(plain);
  if (typeof value === "object" && value !== null) return Object.fromEntries(Object.entries(value).map(([k, v]) => [k, plain(v)]));
  return value ?? null;
}

export function decodeCall(input: Hex, depth = 0): Record<string, unknown> {
  if (input === "0x") return { status: "none", selector: null, name: null, args: null };
  const selector = input.slice(0, 10);
  try {
    const { functionName, args } = decodeFunctionData({ abi: functions as Abi, data: input });
    const item = { status: "decoded", selector, name: functionName, args: plain(args ?? []) };
    if (functionName !== "multicall" || depth > 0) return item;
    const calls = (args?.at(-1) ?? []) as Hex[];
    return { ...item, calls: calls.slice(0, 20).map((call) => decodeCall(call, depth + 1)) };
  } catch {
    return { status: "unknown_selector", selector, name: null, args: null };
  }
}

type Log = { address: Address; topics: [Hex, ...Hex[]] | []; data: Hex; logIndex: number };

export function decodeLog(log: Log) {
  const base = { logIndex: log.logIndex, address: getAddress(log.address), topic: log.topics[0] ?? null };
  // ERC-20 and ERC-721 share the Transfer topic. Only the number of indexed fields tells them apart.
  for (const [standard, abi] of [["erc721", erc721Abi], ["erc20", erc20Abi], [null, events]] as [string | null, Abi][]) {
    try {
      const { eventName, args } = decodeEventLog({ abi, data: log.data, topics: log.topics, strict: true });
      return { ...base, status: "decoded", name: eventName ?? null, standard, args: args as unknown as Record<string, unknown> };
    } catch {}
  }
  return { ...base, status: "unknown_event", name: null, standard: null, args: null };
}

export async function readTransaction(chain: ChainContext, input: TxInput): Promise<HandlerResult> {
  const { client, config } = chain;
  const snapshot = await takeSnapshot(chain);
  const missing = (error: unknown): null => {
    if ((error as Error).name === "TransactionNotFoundError" || (error as Error).name === "TransactionReceiptNotFoundError") return null;
    throw error;
  };
  const [tx, receipt] = await rpc(
    Promise.all([
      client.getTransaction({ hash: input.hash }).catch(missing),
      client.getTransactionReceipt({ hash: input.hash }).catch(missing),
    ]),
  );
  if (!tx) throw new CanonError("NOT_FOUND", `No transaction ${input.hash} on Robinhood Chain`);
  const block = receipt && (await rpc(client.getBlock({ blockNumber: receipt.blockNumber })));

  const logs = (receipt?.logs ?? []).slice(0, 200).map((log) => decodeLog(log as Log));
  const transfers = logs.filter((log) => log.name === "Transfer" && log.args);
  const addresses = [...new Set(transfers.filter((t) => t.standard === "erc20").map((t) => t.address))].slice(0, 25);
  const tokens = new Map(await Promise.all(addresses.map(async (a) => [a, await tokenInfo(chain, a)] as const)));
  const explorerUrl = `${config.explorerUrl}/tx/${input.hash}`;
  const fee = receipt ? receipt.gasUsed * receipt.effectiveGasPrice : null;

  return {
    request: { ...input },
    data: {
      hash: input.hash,
      status: receipt ? (receipt.status === "success" ? "success" : "reverted") : "pending",
      from: getAddress(tx.from),
      to: tx.to ? getAddress(tx.to) : null,
      contractCreated: receipt?.contractAddress ? getAddress(receipt.contractAddress) : null,
      value: amountFromUnits(tx.value, 18),
      fee: fee === null ? null : amountFromUnits(fee, 18),
      nonce: tx.nonce,
      blockNumber: receipt?.blockNumber.toString() ?? null,
      confirmations: receipt ? (snapshot.blockNumber > receipt.blockNumber ? snapshot.blockNumber - receipt.blockNumber + 1n : 1n).toString() : "0",
      timestamp: block ? new Date(Number(block.timestamp) * 1000).toISOString() : null,
      call: decodeCall(tx.input),
      transfers: transfers.map(({ address, logIndex, standard, args }) => {
        const { from, to, value, tokenId } = args as { from: string; to: string; value?: bigint; tokenId?: bigint };
        const token = tokens.get(address);
        return {
          logIndex, standard, token: address, symbol: token?.symbol ?? null, from, to,
          amount: value !== undefined && token ? amountFromUnits(value, token.decimals) : null,
          rawValue: value?.toString() ?? null,
          tokenId: tokenId?.toString() ?? null,
        };
      }),
      events: logs.map((log) => ({ ...log, args: plain(log.args) })),
      eventCount: receipt?.logs.length ?? 0,
      explorerUrl,
    },
    sources: [chainSource(snapshot, explorerUrl)],
    // A mined transaction does not go stale. What can be out of date is the chain head it was read against.
    freshness: assessFreshness(snapshot.observedAt, 120, new Date()),
  };
}
