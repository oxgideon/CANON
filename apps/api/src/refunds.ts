import { type ChainContext, CanonError, TRANSFER_WITH_AUTHORIZATION, matchPayment, rpc } from "@canon/core";
import { type Address, type Hex, concat, encodeAbiParameters, encodeFunctionData, getAddress, keccak256, parseAbiParameters, slice } from "viem";
import type { Config } from "./config.js";
import { multisigAbi, usdgAbi } from "./contracts.js";
import type { PaymentRow, RefundRow, Store } from "./db/store.js";

/**
 * Refunds. A payment is `refund_due` once the witness has decided that no response will ever be delivered for it. Then:
 *
 *   approved     two people agreed to it, and what the multisig has to sign is fixed
 *   signed       the multisig signed it, so from now on it could be on the chain, whoever says otherwise
 *   sent         an operator says that it was submitted. This changes nothing about what follows
 *   refunded     a finalized block holds exactly this transfer, made with exactly this authorization
 *   investigate  the authorization was used up without that transfer. People have to look
 *
 * CANON never holds a key that could pay one, and never submits one. Whether a transaction succeeded is never taken as
 * proof: USDG reports success for an authorization that was used before, and moves nothing.
 */

/** Until a real multisig has passed the check on a copy of the real chain. See Refunds in docs/DEPLOYMENT.md. */
const PRODUCTION_REFUNDS_ENABLED: boolean = false;
const VALID_SECONDS = 24 * 3600;
const LOG_WINDOW = 9_000n;
const [MIN_THRESHOLD, MIN_OWNERS] = [2n, 3];
/** Where USDG keeps the address of its implementation, and that of a second contract, which holds the rules for authorizations. */
const CODE_SLOTS = ["0x360894a13ba1a3210667c828492db98dca3e2076cc3735a920a3ca505d382bbc", "0x2fd2aaa45bbe436fda05d4bfa9527cf171065653c03726b9b3188b6240718865"] as const;
/** The code of both whose rules this file relies on, read on 2026-12-24. */
export const REVIEWED_USDG_CODE: Hex = keccak256(concat(["0x3a551ac5c744af57e68a1d1431ac403c0f516ffd7d224a75746aee11fc4f3baf", "0x2512bf74f82939b5f4ac8f48057e4903fc53c894c7415228c3f4d5c8685a9f06"]));

/** One hash over all the code that USDG runs for a payment. */
export async function usdgCode(client: ChainContext["client"], usdg: Address): Promise<Hex> {
  const hashes = await Promise.all(CODE_SLOTS.map(async (slot) => {
    const value = await rpc(client.getStorageAt({ address: usdg, slot }));
    const code = await rpc(client.getCode({ address: value && BigInt(value) !== 0n ? getAddress(slice(value, 12)) : usdg }));
    return keccak256(code ?? "0x");
  }));
  return keccak256(concat(hashes));
}

/** One for each payment, for ever: whatever is forgotten or done twice, USDG makes at most one transfer with it. */
export const refundNonce = (deployment: string, paymentKey: string): Hex =>
  keccak256(encodeAbiParameters(parseAbiParameters("string, string, string"), ["CANON refund/1", deployment, paymentKey]));

type Query = <T = Record<string, string>>(text: string, values?: unknown[]) => Promise<T[]>;
const refuse = (message: string) => new CanonError("INVALID_REQUEST", message);
const now = () => Math.floor(Date.now() / 1000);

type Fate = { is: "unused" } | { is: "expired" } | { is: "paid"; transactionHash: Hex; logIndex: number } | { is: "other"; why: string };

export class Refunds {
  constructor(
    readonly config: Config,
    readonly chain: ChainContext,
    readonly store: Store,
    /** Runs as the operator's own login, which is how the witness tells people apart. */
    readonly witness: Query,
    /** Only tests on a local chain change this, because its USDG is a stand-in. */
    readonly reviewedCode: Hex = REVIEWED_USDG_CODE,
  ) {}

  async #payment(id: string): Promise<PaymentRow> {
    const payment = await this.store.findPayment({ id });
    if (!payment) throw new CanonError("NOT_FOUND", `No payment ${id}`);
    return payment;
  }

  /** Everything that makes a signed refund goes through here. */
  async #assertAllowed(): Promise<Address> {
    await this.chain.assertChain();
    const { client } = this.chain;
    const isLocal = /^anvil\//.test(await rpc(client.request({ method: "web3_clientVersion" } as never)).then(String, () => ""));
    if (!PRODUCTION_REFUNDS_ENABLED && (!isLocal || this.config.env.NODE_ENV === "production")) throw refuse("Refunds are disabled outside a local test chain, until a real multisig has passed the check in docs/DEPLOYMENT.md");
    const usdg = this.config.chain.usdg as Address;
    if ((await usdgCode(client, usdg)) !== (isLocal ? this.reviewedCode : REVIEWED_USDG_CODE)) throw refuse(`The code of USDG changed. Refunds are paused until its rules have been reviewed again`);
    const wallet = this.config.env.REFUND_WALLET_ADDRESS as Address | undefined;
    if (!wallet) throw refuse("Set REFUND_WALLET_ADDRESS");
    if (!(await rpc(client.getCode({ address: wallet })))) throw refuse("The refund wallet must be a multisig contract, not an ordinary wallet");
    const read = { address: wallet, abi: multisigAbi } as const;
    const [threshold, owners] = await Promise.all([rpc(client.readContract({ ...read, functionName: "getThreshold" })), rpc(client.readContract({ ...read, functionName: "getOwners" }))]).catch((error) => {
      throw new CanonError("INVALID_REQUEST", "The refund wallet does not say how many of its owners have to sign", { cause: error });
    });
    if (threshold < MIN_THRESHOLD || new Set(owners.map((o) => o.toLowerCase())).size < MIN_OWNERS) throw refuse(`The refund wallet needs at least ${MIN_OWNERS} owners, ${MIN_THRESHOLD} of whom sign. It has ${owners.length}, and ${threshold} sign`);
    return wallet;
  }

  /** The first person. Returns the number that a second person approves in the witness. */
  async request(id: string): Promise<string> {
    const payment = await this.#payment(id);
    if (payment.status !== "refund_due") throw refuse(`Payment ${id} is ${payment.status}, so no refund is due`);
    const wallet = this.config.env.REFUND_WALLET_ADDRESS;
    if (!wallet) throw refuse("Set REFUND_WALLET_ADDRESS");
    const [at] = await this.witness("SELECT seq, head FROM canon_witness.status()");
    const [asked] = await this.witness("SELECT canon_witness.request('refund', $1, $2, $3, $4) AS id", [payment.authorizationKey, at?.seq, at?.head, wallet]);
    return asked?.id as string;
  }

  /**
   * What the multisig has to sign, once two people have agreed. If an earlier one expired unused, this is the same
   * refund with a later expiry, and with the same nonce.
   */
  async prepare(id: string): Promise<{ row: RefundRow; typed: ReturnType<Refunds["typedData"]> }> {
    const wallet = await this.#assertAllowed();
    const payment = await this.#payment(id);
    if (payment.status !== "refund_due") throw refuse(`Payment ${id} is ${payment.status}, so no refund is due`);
    const [[known], [agreed], [status]] = [
      await this.witness("SELECT decision FROM canon_witness.payment($1)", [payment.authorizationKey]),
      await this.witness("SELECT * FROM canon_witness.refund_approval($1)", [payment.authorizationKey]),
      await this.witness("SELECT deployment FROM canon_witness.status()"),
    ];
    if (known?.decision !== "refund") throw refuse("The witness has no decision for a refund of this payment");
    if (!agreed || !status) throw refuse("Two people have to agree first: one runs `refunds request`, and another `witness approve`");
    if (agreed.wallet !== wallet) throw refuse(`It was agreed to pay this from ${agreed.wallet}. Its nonce protects only that wallet, so it cannot be paid from another one`);
    await this.#assertTaken(payment);
    const nonce = refundNonce(status.deployment as string, payment.authorizationKey);
    const before = await this.store.findRefund(id);
    const row = before ?? (await this.store.startRefund({ paymentId: id, wallet, nonce, requestedBy: agreed.requested_by as string, approvedBy: agreed.approved_by as string, validBefore: now() + VALID_SECONDS }));
    if (!row) throw refuse("Someone else is working on this refund");
    // Our records may be older than the chain, so ask it, even about a refund that seems new.
    const after = await this.check(id);
    if (after.status !== "approved") throw refuse(`This refund is ${after.status}${after.note ? `: ${after.note}` : ""}`);
    const fresh = after.validBefore - now() < VALID_SECONDS / 2 ? await this.store.moveRefund(after, { validBefore: now() + VALID_SECONDS }) : after;
    if (!fresh) throw refuse("Someone else is working on this refund");
    return { row: fresh, typed: this.typedData(payment, fresh) };
  }

  typedData(payment: PaymentRow, refund: RefundRow) {
    const { env, chain } = this.config;
    return {
      domain: { name: env.X402_ASSET_NAME, version: env.X402_ASSET_VERSION, chainId: chain.chainId, verifyingContract: payment.asset as Address },
      types: TRANSFER_WITH_AUTHORIZATION, primaryType: "TransferWithAuthorization",
      message: { from: refund.wallet as Address, to: payment.payer as Address, value: BigInt(payment.amountUnits), validAfter: 0n, validBefore: BigInt(refund.validBefore), nonce: refund.nonce as Hex },
    } as const;
  }

  /** Checks the multisig's signature and saves it, before anyone sees what to submit. */
  async sign(id: string, signature: Hex): Promise<Hex> {
    await this.#assertAllowed();
    const [payment, row] = [await this.#payment(id), await this.store.findRefund(id)];
    if (row?.status !== "approved" || payment.status !== "refund_due") throw refuse(`This refund is ${row?.status ?? payment.status}, not approved`);
    const typed = this.typedData(payment, row);
    if (row.validBefore <= now()) throw refuse("This expired before it was signed. Prepare it again");
    if (!(await rpc(this.chain.client.verifyTypedData({ ...typed, address: row.wallet as Address, signature })))) throw refuse("The refund wallet does not accept this signature");
    if (!(await this.store.moveRefund(row, { status: "signed", signature }))) throw refuse("Someone else is working on this refund");
    return this.calldata(payment, { ...row, signature });
  }

  calldata(payment: PaymentRow, refund: RefundRow): Hex {
    const { from, to, value, validAfter, validBefore, nonce } = this.typedData(payment, refund).message;
    return encodeFunctionData({ abi: usdgAbi, functionName: "transferWithAuthorization", args: [from, to, value, validAfter, validBefore, nonce, refund.signature as Hex] });
  }

  async sent(id: string, reportedHash: Hex): Promise<void> {
    const row = await this.store.findRefund(id);
    if (row?.status !== "signed" && row?.status !== "sent") throw refuse(`This refund is ${row?.status ?? "not started"}, not signed`);
    if (!(await this.store.moveRefund(row, { status: "sent", reportedHash }))) throw refuse("Someone else is working on this refund");
  }

  /** Brings a refund in line with what a finalized block says. Safe to repeat at any time. */
  async check(id: string): Promise<RefundRow> {
    const [payment, row] = [await this.#payment(id), await this.store.findRefund(id)];
    if (!row) throw refuse("This refund was not started");
    if (row.status === "refunded") return row;
    const fate = await this.#fate(payment, row);
    if (fate.is === "paid") await this.store.finishRefund(row, { refundTransactionHash: fate.transactionHash, refundLogIndex: fate.logIndex });
    // An expiry that is final means that the old signature is worthless, so it is safe to sign again.
    else if (fate.is === "expired" && row.status !== "approved") await this.store.moveRefund(row, { status: "approved", signature: null, reportedHash: null, validBefore: now() + VALID_SECONDS, note: "an earlier authorization expired unused" });
    else if (fate.is === "other") await this.store.moveRefund(row, { status: "investigate", note: fate.why });
    return (await this.store.findRefund(id)) as RefundRow;
  }

  async #fate(payment: PaymentRow, refund: RefundRow): Promise<Fate> {
    const { client } = this.chain;
    await this.chain.assertChain();
    const final = await rpc(client.getBlock({ blockTag: "finalized" }));
    const [address, authorizer, nonce] = [payment.asset as Address, refund.wallet as Address, refund.nonce as Hex];
    if (!(await rpc(client.readContract({ address, abi: usdgAbi, functionName: "authorizationState", args: [authorizer, nonce], blockNumber: final.number }))))
      return final.timestamp >= BigInt(refund.validBefore) ? { is: "expired" } : { is: "unused" };
    // A refund cannot be older than its payment.
    const first = BigInt(payment.blockNumber ?? payment.claimedAtBlock);
    for (let to = final.number; to >= first; to -= LOG_WINDOW) {
      const range = { address, abi: usdgAbi, args: { authorizer, nonce }, fromBlock: to - LOG_WINDOW + 1n > first ? to - LOG_WINDOW + 1n : first, toBlock: to } as const;
      const [[used], [cancelled]] = await rpc(Promise.all([client.getContractEvents({ ...range, eventName: "AuthorizationUsed" }), client.getContractEvents({ ...range, eventName: "AuthorizationCanceled" })]));
      if (cancelled) return { is: "other", why: `the refund wallet cancelled the authorization in ${cancelled.transactionHash}` };
      if (!used) continue;
      const receipt = await rpc(client.getTransactionReceipt({ hash: used.transactionHash }));
      const match = matchPayment(receipt.logs, { asset: address, payer: authorizer, payTo: payment.payer as Address, amount: BigInt(payment.amountUnits), authorizationNonce: nonce });
      return match ? { is: "paid", transactionHash: receipt.transactionHash, logIndex: match.logIndex } : { is: "other", why: `the authorization was used for something else in ${receipt.transactionHash}` };
    }
    return { is: "other", why: "the authorization was used, but no event of it was found" };
  }

  /** The money has to have arrived, by the chain's account and not by ours. */
  async #assertTaken(payment: PaymentRow): Promise<void> {
    if (!payment.transactionHash || !payment.finalizedAt) throw refuse("The payment itself is not final yet");
    const { client } = this.chain;
    const [receipt, final] = await Promise.all([rpc(client.getTransactionReceipt({ hash: payment.transactionHash as Hex })), rpc(client.getBlock({ blockTag: "finalized" }))]);
    const match = matchPayment(receipt.logs, { asset: payment.asset as Address, payer: payment.payer as Address, payTo: payment.payTo as Address, amount: BigInt(payment.amountUnits), authorizationNonce: payment.authorizationNonce as Hex });
    if (!match || receipt.blockNumber > final.number) throw refuse("The chain does not show this payment as final");
  }

  /** Finalized transfers of USDG to `payTo` that no payment on record accounts for. Lists them, and does nothing else. */
  async unexplained(payTo: Address, fromBlock: bigint): Promise<{ transactionHash: Hex; logIndex: number; from: Address; units: string; blockNumber: string }[]> {
    const { client } = this.chain;
    await this.chain.assertChain();
    const { number: final } = await rpc(client.getBlock({ blockTag: "finalized" }));
    const found = [];
    for (let from = fromBlock; from <= final; from += LOG_WINDOW) {
      const to = from + LOG_WINDOW - 1n;
      const events = await rpc(client.getContractEvents({ address: this.config.chain.usdg as Address, abi: usdgAbi, eventName: "Transfer", args: { to: payTo }, fromBlock: from, toBlock: to < final ? to : final }));
      const known = await this.store.knownTransfers([...new Set(events.map((e) => e.transactionHash))]);
      for (const { transactionHash, logIndex, args, blockNumber } of events)
        if (!known.has(`${transactionHash}:${logIndex}`)) found.push({ transactionHash, logIndex, from: args.from as Address, units: String(args.value), blockNumber: blockNumber.toString() });
    }
    return found;
  }
}
