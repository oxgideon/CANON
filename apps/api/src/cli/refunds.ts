/**
 * Refunds for payments that will never get a response. See Refunds in docs/DEPLOYMENT.md. It holds no key and never
 * sends anything: the refund wallet's owners sign, and anyone can submit what they signed.
 *
 *   refunds                          list paid calls that were never answered
 *   refunds close <payment id>       ask to give up a response, so that a refund can be decided. Another person approves it
 *   refunds request <payment id>     ask for a refund. Another person approves it with `witness approve`
 *   refunds prepare <payment id>     print what the multisig has to sign
 *   refunds sign <payment id> <signature>   check and save the multisig's signature, and print what to submit
 *   refunds sent <payment id> <transaction hash>   note where it was submitted. This proves nothing
 *   refunds check [payment id]       see what the finalized chain says about one refund, or all open ones
 *   refunds reconcile <pay-to address> <first block>   list transfers to CANON that no payment on record explains
 */
import { amountFromUnits, createChain, useEnvironmentProxy } from "@canon/core";
import pg from "pg";
import { type Hex, getAddress, isAddress, isHex } from "viem";
import { privateKeyToAccount } from "viem/accounts";
import { type OperatorSession, operatorKey, parsePin, signOrSave } from "../authority.js";
import { loadConfig } from "../config.js";
import { openStore } from "../db/store.js";
import { Refunds, evidenceContent, recordFrom } from "../refunds.js";
import { openSession } from "../witness.js";

const config = loadConfig({ ...process.env, X402_ENFORCE: "false", WITNESS_DATABASE_URL: undefined });
const { env } = config;
if (env.OUTBOUND_USE_ENV_PROXY) useEnvironmentProxy();
const [command = "list", id = "", value = ""] = process.argv.slice(2).filter((arg) => arg !== "--");
const print = (data: unknown) => console.log(JSON.stringify(data, (_, v) => (typeof v === "bigint" ? v.toString() : v), 2));
const isHash = (hash: string): hash is Hex => /^0x[0-9a-fA-F]{64}$/.test(hash);

const account = operatorKey(process.env, privateKeyToAccount);
const store = await openStore(env.DATABASE_URL, { readOnly: true });
let witness: pg.Client | null = null;
/** Connects only for the commands that need it. */
const query = async <T,>(text: string, values: unknown[] = []): Promise<T[]> => {
  if (!witness) {
    if (!process.env.WITNESS_OPERATOR_URL) throw new Error("Set WITNESS_OPERATOR_URL to your own login to the witness");
    witness = new pg.Client({ connectionString: process.env.WITNESS_OPERATOR_URL, connectionTimeoutMillis: 10_000 });
    await witness.connect();
  }
  return (await witness.query(text, values)).rows as T[];
};
/** Why the witness holds a payment, if it does. Only operators can ask it. */
const heldFor = async (key: string): Promise<string | null> => {
  if (!process.env.WITNESS_OPERATOR_URL) return "not known: set WITNESS_OPERATOR_URL to see it";
  try {
    return (await query<{ held: string | null }>("SELECT held FROM canon_witness.payment($1)", [key]))[0]?.held ?? null;
  } catch {
    return "not known: the witness did not answer";
  }
};
// The stand-in for USDG on a local test chain has other code. Outside one, refunds are refused before this is looked at.
const make = (session: OperatorSession | null) => new Refunds(config, createChain(config.chain), store, query, session?.operators ?? { current: null, refund: () => null, refunds: [], vaults: [], wallets: [] }, env.NODE_ENV === "test" ? ((process.env.TEST_USDG_CODE as Hex | undefined) ?? undefined) : undefined, recordFrom(config));
/** Checks who the operators are, and all that they approved. */
const opened = async () => {
  const pin = parsePin(env.OPERATOR_LIST ?? "");
  if (!pin) throw new Error("Set OPERATOR_LIST to the list of operators that you know: a version and a hash");
  const session = await openSession(query, pin);
  return { session, refunds: make(session) };
};
/** Signs what the first of two operators asks for, or says what to sign. */
const ask = async (session: OperatorSession, action: string, key: string, content: Hex) =>
  signOrSave(session, { step: "request", message: session.message(action, key, content), payload: null }, account);
try {
  if (command === "list") {
    const rows = await store.unsignedPayments();
    if (!rows.length) console.log("Every settled payment was signed.");
    for (const p of rows) {
      const refund = await store.findRefund(p.id);
      print({
        id: p.id, status: p.status, ...(p.paidUnits !== null && { arrivedUnits: p.paidUnits }), final: p.finalizedAt !== null, reason: p.failureReason, held: p.status === "settled" ? await heldFor(p.authorizationKey) : null, amountUsdg: amountFromUnits(BigInt(p.amountUnits), 6).decimal, refundTo: p.payer, payTo: p.payTo,
        transactionHash: p.transactionHash, transferLogIndex: p.transferLogIndex, blockNumber: p.blockNumber, authorizationNonce: p.authorizationNonce, witnessKey: p.authorizationKey,
        endpoint: p.endpoint, payloadHash: p.payloadHash, paidAt: new Date(p.createdAt).toISOString(), keptUntil: p.retainUntil && new Date(p.retainUntil).toISOString(),
        refund: refund && { status: refund.status, wallet: refund.wallet, nonce: refund.nonce, requestedBy: refund.requestedBy, approvedBy: refund.approvedBy, validBefore: refund.validBefore, reportedHash: refund.reportedHash, note: refund.note },
        refundTransactionHash: p.refundTransactionHash,
      });
    }
  } else if (command === "close") {
    const row = await store.findPayment({ id });
    if (!row || row.status !== "settled" || row.finalizedAt === null) throw new Error("Only a payment that is settled, in a finalized block, can be closed");
    const held = await heldFor(row.authorizationKey);
    if (held) throw new Error(`The witness holds payment ${row.id}: ${held}. While it is, nothing is decided. First one operator has to run \`witness release ${row.authorizationKey}\`, and another has to approve it. Look into it first: a refund for a payment that was already answered or refunded cannot be taken back`);
    const { session, refunds } = await opened();
    const original = await refunds.original(row.authorizationKey);
    console.log(`The payment was made in ${original.transactionHash}. ${await ask(session, "close", row.authorizationKey, evidenceContent(original))}. Then the response is given up, unless it was decided on first, and the running API decides for a refund within two minutes. Once the list shows refund_due, request the refund.`);
  } else if (command === "request") {
    const { session, refunds } = await opened();
    const { key, content } = await refunds.request(id);
    console.log(await ask(session, "refund", key, content));
  }
  else if (command === "prepare") print((await (await opened()).refunds.prepare(id)).typed);
  else if (command === "sign" && isHex(value)) print({ to: config.chain.usdg, value: "0", data: await (await opened()).refunds.sign(id, value) });
  else if (command === "sent" && isHash(value)) {
    await make(null).sent(id, value);
    console.log("Noted. Run `refunds check` once the block is final.");
  } else if (command === "check") {
    const { refunds } = await opened();
    for (const paymentId of id ? [id] : (await store.submittedRefunds()).map((r) => r.paymentId)) {
      const { status, note, validBefore } = await refunds.check(paymentId);
      print({ id: paymentId, status, note, ...(["signed", "sent"].includes(status) && { validBefore: new Date(validBefore * 1000).toISOString(), advice: "not seen in a finalized block yet. Submitting the same bytes again is safe" }) });
    }
  } else if (command === "reconcile" && isAddress(id) && /^\d+$/.test(value)) print(await make(null).unexplained(getAddress(id), BigInt(value)));
  else throw new Error("Usage: refunds [list | close <id> | request <id> | prepare <id> | sign <id> <signature> | sent <id> <transaction hash> | check [id] | reconcile <address> <first block>]");
} catch (error) {
  console.error((error as Error).message);
  process.exitCode = 1;
} finally {
  await store.close();
  await (witness as pg.Client | null)?.end();
}
