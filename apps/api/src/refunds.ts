import { type ChainContext, CanonError, rpc } from "@canon/core";
import { type Address, type Hex, isAddressEqual, parseEventLogs } from "viem";
import { usdgAbi } from "./contracts.js";
import type { PaymentRow, Store } from "./db/store.js";

/**
 * Bookkeeping for refunds. CANON holds no key that could send one: the operator sends the USDG, and this checks and
 * records that they did. See Refunds in docs/DEPLOYMENT.md.
 */
export async function recordRefund(store: Store, chain: ChainContext, confirmations: number, id: string, hash: Hex): Promise<PaymentRow> {
  const refuse = (message: string) => new CanonError("INVALID_REQUEST", message);
  const payment = await store.findPayment({ id });
  if (!payment) throw new CanonError("NOT_FOUND", `No payment ${id}`);
  if (payment.status !== "refund_due") throw refuse(`Payment ${id} is ${payment.status}. ${payment.status === "settled" ? "Close it before sending a refund, so that it cannot also be delivered" : "No refund is due"}`);
  await chain.assertChain();
  const [receipt, head] = await Promise.all([rpc(chain.client.getTransactionReceipt({ hash })), rpc(chain.client.getBlockNumber({ cacheTime: 0 }))]);
  if (receipt.status !== "success") throw refuse("The refund transaction reverted");
  if (head - receipt.blockNumber + 1n < BigInt(confirmations)) throw refuse(`The refund needs ${confirmations} confirmations`);
  if (payment.blockNumber && receipt.blockNumber < BigInt(payment.blockNumber)) throw refuse("The refund is older than the payment");
  const transfers = parseEventLogs({ abi: usdgAbi, eventName: "Transfer", logs: receipt.logs }).filter(
    ({ address, args }) =>
      isAddressEqual(address, payment.asset as Address) && isAddressEqual(args.to, payment.payer as Address) &&
      !isAddressEqual(args.from, payment.payer as Address) && args.value === BigInt(payment.amountUnits),
  );
  for (const { logIndex } of transfers) {
    // One transaction may refund several payments, but each transfer counts once.
    if (await store.refundTransferUsed(receipt.transactionHash, logIndex)) continue;
    const row = await store.recordRefund(id, { refundTransactionHash: receipt.transactionHash, refundLogIndex: logIndex });
    if (row) return row;
    throw refuse(`Payment ${id} changed while the refund was being recorded`);
  }
  throw refuse(`${hash} holds no unrecorded transfer of ${payment.amountUnits} units to ${payment.payer}`);
}
