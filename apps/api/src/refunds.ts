import { type ChainContext, CanonError, TRANSFER_WITH_AUTHORIZATION, authorizedTransfers, matchPayment, rpc } from "@canon/core";
import { type Address, type Hex, concat, encodeAbiParameters, encodeFunctionData, getAddress, isAddressEqual, keccak256, parseAbiParameters, slice } from "viem";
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
 * A refund mirrors one payment: it returns exactly one finalized transfer into a known vault of CANON, to the same payer,
 * in the same token and amount. That is read from the witness and the chain each time, through the operator's own
 * provider, and never taken from the primary database, which an attacker with the API's access can write.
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

export type Fate = { is: "unused" } | { is: "expired" } | { is: "paid"; transactionHash: Hex; logIndex: number } | { is: "other"; why: string };

/** What a finalized block says about the one authorization that a refund can use. */
export async function refundFate({ client, assertChain }: ChainContext, payment: PaymentRow, refund: Pick<RefundRow, "wallet" | "nonce" | "validBefore">): Promise<Fate> {
  await assertChain();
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

/** The payment that a refund would return, as the witness and the chain have it. */
export interface Original {
  key: string;
  payer: Address;
  asset: Address;
  vault: Address;
  amountUnits: string;
  transactionHash: Hex;
  logIndex: number;
}
/** How long before its authorization expired a payment is searched for. CANON's own terms last 15 minutes at most. */
const SEARCH_SECONDS = 86_400n;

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

  /**
   * Finds the payment itself, by its key and the terms at the witness. Everyone who approves or prepares a refund does
   * this for themselves. It looks at nothing that the API wrote anywhere else.
   */
  async original(key: string): Promise<Original> {
    const [known] = await this.witness("SELECT terms, valid_before FROM canon_witness.payment($1)", [key]);
    if (!known) throw refuse("The witness has no record of this payment");
    const parts = /^eip155:(\d+):(0x[0-9a-f]{40}):(0x[0-9a-f]{40}):(0x[0-9a-f]{64})$/.exec(key);
    const [payer, asset, payTo, amountUnits, ...more] = (known.terms as string).split(",");
    if (!parts || more.length || !payer || !asset || !payTo || !/^[1-9]\d*$/.test(amountUnits ?? "")) throw refuse("The witness's record of this payment cannot be read");
    const { env, chain } = this.config;
    if (Number(parts[1]) !== chain.chainId || parts[2] !== asset || parts[3] !== payer) throw refuse("The key of this payment does not fit its terms");
    if (!isAddressEqual(asset as Address, chain.usdg)) throw refuse(`This payment was not made in ${chain.usdg}`);
    const vaults = [env.X402_PAY_TO, ...env.X402_PREVIOUS_PAY_TO].filter((v) => v !== undefined);
    if (!vaults.length) throw refuse("Set X402_PAY_TO to CANON's vault, and X402_PREVIOUS_PAY_TO to those before it. Do not copy them from the API");
    if (!vaults.some((vault) => isAddressEqual(vault, payTo as Address))) throw refuse(`This payment went to ${payTo}, which is not a vault of CANON. There is nothing to refund, and the record of it is false`);

    const { client } = this.chain;
    await this.chain.assertChain();
    const [address, authorizer, nonce] = [getAddress(asset), getAddress(payer), parts[4] as Hex];
    const final = await rpc(client.getBlock({ blockTag: "finalized" }));
    const until = BigInt(known.valid_before as string);
    const timeOf = async (blockNumber: bigint) => (await rpc(client.getBlock({ blockNumber }))).timestamp;
    // The first block that is too late for this authorization, or the one after the last.
    let [low, high] = [0n, final.number + 1n];
    while (low < high) {
      const middle = (low + high) / 2n;
      if ((await timeOf(middle)) >= until) high = middle;
      else low = middle + 1n;
    }
    let used;
    for (let to = low - 1n; to >= 0n && !used && (await timeOf(to)) >= until - SEARCH_SECONDS; to -= LOG_WINDOW)
      [used] = await rpc(client.getContractEvents({ address, abi: usdgAbi, eventName: "AuthorizationUsed", args: { authorizer, nonce }, fromBlock: to - LOG_WINDOW + 1n > 0n ? to - LOG_WINDOW + 1n : 0n, toBlock: to }));
    if (!used) throw refuse("No finalized block has this payment, so there is nothing to refund");
    const receipt = await rpc(client.getTransactionReceipt({ hash: used.transactionHash }));
    const match = receipt.status === "success" ? matchPayment(receipt.logs, { asset: address, payer: authorizer, payTo: getAddress(payTo), amount: BigInt(amountUnits as string), authorizationNonce: nonce }) : null;
    if (!match) {
      const moved = authorizedTransfers(receipt.logs, address).find((t) => t.authorizationNonce === nonce)?.transfer;
      throw refuse(`The chain shows something else than the record of this payment: ${moved ? `${moved.value} units to ${moved.to}` : "nothing was moved"}, in ${receipt.transactionHash}`);
    }
    return { key, payer: authorizer, asset: address, vault: getAddress(payTo), amountUnits: amountUnits as string, transactionHash: receipt.transactionHash, logIndex: match.logIndex };
  }

  /** The payment on the chain, and our own record only as far as it says the same. */
  async #assertTaken(payment: PaymentRow): Promise<void> {
    const original = await this.original(payment.authorizationKey);
    const same = isAddressEqual(original.payer, payment.payer as Address) && isAddressEqual(original.asset, payment.asset as Address) && original.amountUnits === payment.amountUnits;
    if (!same) throw refuse("Our own record of this payment says something else than the witness and the chain. Someone has changed it");
  }

  /** Whether the witness decided for a refund, and the chain has none. What our own record says about either is not asked. */
  async #assertDue(payment: PaymentRow): Promise<void> {
    const [known] = await this.witness("SELECT decision FROM canon_witness.payment($1)", [payment.authorizationKey]);
    if (known?.decision !== "refund") throw refuse(`Payment ${payment.id} is ${payment.status}, and the witness has no decision for a refund of it`);
    await this.#assertTaken(payment);
    const row = await this.store.findRefund(payment.id);
    if (row && (await this.check(payment.id)).status === "refunded") throw refuse(`Payment ${payment.id} is refunded`);
  }

  /** The first person. Returns the number that a second person approves in the witness. */
  async request(id: string): Promise<string> {
    const payment = await this.#payment(id);
    await this.#assertDue(payment);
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
    await this.#assertDue(payment);
    const [[agreed], [status]] = [
      await this.witness("SELECT * FROM canon_witness.refund_approval($1)", [payment.authorizationKey]),
      await this.witness("SELECT deployment FROM canon_witness.status()"),
    ];
    if (!agreed || !status) throw refuse("Two people have to agree first: one runs `refunds request`, and another `witness approve`");
    if (agreed.wallet !== wallet) throw refuse(`It was agreed to pay this from ${agreed.wallet}. Its nonce protects only that wallet, so it cannot be paid from another one`);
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
    if (row?.status !== "approved") throw refuse(`This refund is ${row?.status ?? "not started"}, not approved`);
    await this.#assertDue(payment);
    // What the owners signed has to be what was agreed, whatever became of our record since.
    const [[agreed], [status]] = [await this.witness("SELECT * FROM canon_witness.refund_approval($1)", [payment.authorizationKey]), await this.witness("SELECT deployment FROM canon_witness.status()")];
    if (agreed?.wallet !== row.wallet || row.nonce !== refundNonce(status?.deployment as string, payment.authorizationKey)) throw refuse("The record of this refund says something else than two people agreed to");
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
    const fate = await refundFate(this.chain, payment, row);
    if (fate.is === "paid") {
      if (row.status !== "refunded") await this.store.moveRefund(row, { status: "refunded", reportedHash: fate.transactionHash, note: null });
    } else if (row.status === "refunded" && fate.is === "unused")
      await this.store.moveRefund(row, { status: row.signature ? "signed" : "approved", note: "this was marked as refunded, and no finalized block shows it" });
    // An expiry that is final means that the old signature is worthless, so it is safe to sign again.
    else if (fate.is === "expired" && row.status !== "approved") await this.store.moveRefund(row, { status: "approved", signature: null, reportedHash: null, validBefore: now() + VALID_SECONDS, note: "an earlier authorization expired unused" });
    else if (fate.is === "other") await this.store.moveRefund(row, { status: "investigate", note: fate.why });
    return (await this.store.findRefund(id)) as RefundRow;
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
