/**
 * Lists paid calls that were never signed, and records refunds that the operator has sent. It never sends money.
 *
 *   refunds                      list them, with the evidence for each
 *   refunds close <payment id>   give up on a response, so it can no longer be delivered, and mark a refund as due
 *   refunds record <payment id> <transaction hash>   check a refund on the chain and record it
 */
import { amountFromUnits, createChain, useEnvironmentProxy } from "@canon/core";
import type { Hex } from "viem";
import { loadConfig } from "../config.js";
import { openStore } from "../db/store.js";
import { recordRefund } from "../refunds.js";

const { env, chain } = loadConfig({ ...process.env, X402_ENFORCE: "false" });
if (env.OUTBOUND_USE_ENV_PROXY) useEnvironmentProxy();
const store = await openStore(env.DATABASE_URL);
const [command = "list", id = "", hash = ""] = process.argv.slice(2).filter((arg) => arg !== "--");
try {
  if (command === "list") {
    const rows = await store.unsignedPayments();
    if (!rows.length) console.log("Every settled payment was signed.");
    for (const p of rows)
      console.log(JSON.stringify({
        id: p.id, status: p.status, final: p.finalizedAt !== null, reason: p.failureReason, amountUsdg: amountFromUnits(BigInt(p.amountUnits), 6).decimal, refundTo: p.payer, payTo: p.payTo,
        transactionHash: p.transactionHash, transferLogIndex: p.transferLogIndex, blockNumber: p.blockNumber, authorizationNonce: p.authorizationNonce,
        endpoint: p.endpoint, payloadHash: p.payloadHash, paidAt: new Date(p.createdAt).toISOString(), keptUntil: p.retainUntil && new Date(p.retainUntil).toISOString(),
        refundTransactionHash: p.refundTransactionHash,
      }, null, 2));
  } else if (command === "close") {
    const row = await store.giveUp(id, "closed by the operator");
    if (!row) throw new Error("Only a payment that is settled, in a finalized block, can be closed");
    console.log(`Payment ${row.id} is given up. The running API decides this within a minute, unless the response was signed first. Once the list shows refund_due, send ${amountFromUnits(BigInt(row.amountUnits), 6).decimal} USDG to ${row.payer}, then record the transaction.`);
  } else if (command === "record" && /^0x[0-9a-fA-F]{64}$/.test(hash)) {
    const row = await recordRefund(store, createChain(chain), env.X402_CONFIRMATIONS, id, hash as Hex);
    console.log(`Recorded the refund of payment ${row.id} in ${row.refundTransactionHash}`);
  } else throw new Error("Usage: refunds [list | close <payment id> | record <payment id> <transaction hash>]");
} catch (error) {
  console.error((error as Error).message);
  process.exitCode = 1;
} finally {
  await store.close();
}
