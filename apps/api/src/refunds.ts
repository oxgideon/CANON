import { type Agreed, type ChainContext, CanonError, type Journal, type KeeperClient, type OperatorList, REVIEWED_USDG_CODE, type RefundRecord, type RegisterEntry, TRANSFER_WITH_AUTHORIZATION, authorizedTransfers, canonicalJson, claimOf, contentHash, createChain, judge, listText, matchPayment, paymentId, readJournal, readRegister, refundNonce, rpc, usdgCode } from "@canon/core";
import { type Address, type Hex, encodeFunctionData, getAddress, isAddressEqual } from "viem";
import { type Operators, type Pin, chainTrust, parsePin } from "./authority.js";
import type { Config } from "./config.js";
import { keepersAt } from "./release.js";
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
export { refundNonce };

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
    const match = matchPayment(receipt.logs, { asset: address, payer: authorizer, payTo: payment.payer as Address, amount: BigInt(unitsOf(payment)), authorizationNonce: nonce });
    return match ? { is: "paid", transactionHash: receipt.transactionHash, logIndex: match.logIndex } : { is: "other", why: `the authorization was used for something else in ${receipt.transactionHash}` };
  }
  return { is: "other", why: "the authorization was used, but no event of it was found" };
}

/** What came in for a payment. It can be another amount than was agreed. */
const unitsOf = (payment: Pick<PaymentRow, "amountUnits" | "paidUnits">) => payment.paidUnits ?? payment.amountUnits;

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
const NOT_FOUND = "No finalized block has this payment, so there is nothing to refund";

/** What two operators sign about a payment that was made: `close` and `disprove` need no more than this. */
export const evidenceContent = (original: Original): Hex => contentHash(canonicalJson({ ...original }));
export const refundContent = (original: Original, wallet: Address, nonce: Hex): Hex => contentHash(canonicalJson({ original: { ...original }, wallet: wallet.toLowerCase(), nonce }));

/** What two operators sign so that both keepers record a refund, before anyone can pay it. */
export const recordOf = (original: Original, wallet: string, nonce: Hex, epoch: number): RefundRecord => ({
  key: original.key, payer: original.payer.toLowerCase(), asset: original.asset.toLowerCase(), vault: original.vault.toLowerCase(), amountUnits: original.amountUnits, transactionHash: original.transactionHash, logIndex: original.logIndex, wallet: wallet.toLowerCase(), nonce, epoch,
});

/** Where the outcomes of payments are on record, and two providers that show the public register. */
export interface OnRecord {
  keepers: [KeeperClient, KeeperClient];
  chains: [ChainContext, ChainContext];
  pin: Pin;
}
/** From an operator's or owner's own settings. Null if they name no keepers. */
export function recordFrom(config: Config): OnRecord | null {
  const { KEEPER_URLS, RPC_URL_SECOND, OPERATOR_LIST } = config.env;
  const pin = parsePin(OPERATOR_LIST ?? "");
  if (!KEEPER_URLS || !RPC_URL_SECOND || !pin) return null;
  return { keepers: keepersAt(KEEPER_URLS), pin, chains: [createChain(config.chain), createChain({ ...config.chain, rpcUrl: RPC_URL_SECOND })] };
}
/** Both journals, read and checked from the first entry. They have to be the same, and neither may be stopped. */
export async function readBothJournals({ keepers, pin }: Pick<OnRecord, "keepers" | "pin">): Promise<Journal> {
  for (let tries = 0; ; tries++) {
    const [first, second] = await Promise.all(keepers.map((keeper) => readJournal(keeper, pin))).catch((error: Error) => {
      throw new CanonError("UPSTREAM_UNAVAILABLE", `The journals of the keepers cannot be believed or read: ${error.message}`, { cause: error });
    }) as [Awaited<ReturnType<typeof readJournal>>, Awaited<ReturnType<typeof readJournal>>];
    if (first.journal.frozen !== null || second.journal.frozen !== null) throw refuse("The keepers were stopped, so nothing about payments is certain. Nothing can be refunded until two operators let them go on");
    if (first.state.number === 1 && second.state.number === 2 && first.journal.head === second.journal.head) return first.journal;
    // One of them can have been read a moment before the other.
    if (tries >= 5) throw refuse("The two keepers have different histories");
    await new Promise((resolve) => setTimeout(resolve, 500));
  }
}

/**
 * Whether this refund is the one outcome of its payment, for everyone to see. Reads both journals and the whole public
 * register, from two providers, up to a finalized block. After this no response to the payment can count any more, unless
 * the payer has shown that it cannot be read.
 */
export async function assertRefundPublic(record: OnRecord, original: Original, wallet: Address, list: OperatorList): Promise<void> {
  const { chains } = record;
  const [one, two] = chains;
  if (new URL(one.config.rpcUrl).host === new URL(two.config.rpcUrl).host) throw refuse("It takes two different providers of the chain. Set RPC_URL and RPC_URL_SECOND");
  const journal = await readBothJournals(record);
  if (contentHash(listText(journal.list)) !== contentHash(listText(list))) throw refuse("The keepers have another list of operators than you. Look at `operator list`, and use the newest");
  const payment = paymentId(original.key);
  const known = journal.known.get(payment);
  if (!known?.refund) throw refuse(known?.response ? "The keepers have a response on record for this payment, so it is not refunded" : "The keepers have no refund on record for this payment. Two operators have to record it first, with `operator record`");
  const { statement } = JSON.parse(known.refund.body) as Agreed<RefundRecord>;
  if (canonicalJson(statement) !== canonicalJson(recordOf(original, wallet, refundNonce(journal.list.deployment, original.key), statement.epoch))) throw refuse("The refund that is on record at the keepers is another one");
  const tag = journal.tag(payment);
  const body = contentHash(known.refund.body);
  const seen: RegisterEntry[][] = [];
  for (const chain of chains) {
    await chain.assertChain();
    const { number } = await rpc(chain.client.getBlock({ blockTag: "finalized" }));
    const { entries } = await readRegister(chain.client, journal.rules, { toBlock: number }).catch((error: Error) => {
      throw new CanonError("UPSTREAM_UNAVAILABLE", `The public register cannot be read: ${error.message}`, { cause: error });
    });
    const { lost, unexplained } = journal.compare(entries);
    if (unexplained.length) throw refuse(`Nobody can explain entry ${unexplained[0]} of the public register, so it could hide an outcome of this payment`);
    if (lost.length) throw refuse(`The public register has outcomes that the keepers do not have, the first in entry ${lost[0]!.id}. Their records went back`);
    const mine = entries.flatMap(({ id, kind, outcomes }) => outcomes.filter((o) => o.tag === tag).map((o) => ({ id, kind, body: o.body })));
    const at = mine.findIndex((m) => m.kind === "refund" && m.body === body);
    if (at < 0) throw refuse("No finalized block has this refund in the public register yet");
    if (!known.unreadable && mine.slice(0, at).some((m) => m.kind === "response")) throw refuse("The public register has a response to this payment, from before the refund");
    seen.push(entries);
  }
  // One of them can have finalized more. What both show has to be the same.
  const [a, b] = seen as [RegisterEntry[], RegisterEntry[]];
  const upTo = Math.min(a.length, b.length);
  if (canonicalJson(a.slice(0, upTo)) !== canonicalJson(b.slice(0, upTo))) throw refuse("The two providers show different entries of the public register");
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
    /** Who may approve what, checked by whoever makes this. Vaults, tokens and the refund wallet come from their list. */
    readonly operators: Pick<Operators, "current" | "refund" | "refunds" | "vaults" | "wallets">,
    /** Only tests on a local chain change this, because its USDG is a stand-in. */
    readonly reviewedCode: Hex = REVIEWED_USDG_CODE,
    /** The keepers. Without them nothing can be prepared once the operators have named any. */
    readonly record: OnRecord | null = null,
  ) {}

  #record(): OnRecord {
    if (!this.record) throw refuse("The operators have named keepers. Set KEEPER_URLS, and RPC_URL and RPC_URL_SECOND to two providers of your own");
    return this.record;
  }

  async #payment(id: string): Promise<PaymentRow> {
    const payment = await this.store.findPayment({ id });
    if (!payment) throw new CanonError("NOT_FOUND", `No payment ${id}`);
    return payment;
  }

  get #list(): OperatorList {
    if (!this.operators.current) throw refuse("There is no list of operators yet");
    return this.operators.current;
  }

  /** In production, nothing about a refund rests on providers that may all be one. */
  #assertClaims(): void {
    if (!chainTrust(this.config, this.#list).claims) throw refuse("The operators have no valid record that shows how independent the providers of the chain are, so nothing can be said about refunds");
  }

  get #wallet(): Address {
    const wallet = this.#list.terms.refundWallet;
    if (!wallet) throw refuse("The list of operators names no refund wallet");
    return wallet;
  }

  /** Everything that makes a signed refund goes through here. */
  async #assertAllowed(): Promise<Address> {
    await this.chain.assertChain();
    const { client } = this.chain;
    const isLocal = /^anvil\//.test(await rpc(client.request({ method: "web3_clientVersion" } as never)).then(String, () => ""));
    if (!PRODUCTION_REFUNDS_ENABLED && (!isLocal || this.config.env.NODE_ENV === "production")) throw refuse("Refunds are disabled outside a local test chain, until a real multisig has passed the check in docs/DEPLOYMENT.md");
    const usdg = this.config.chain.usdg as Address;
    if ((await usdgCode(client, usdg)) !== (isLocal ? this.reviewedCode : REVIEWED_USDG_CODE)) throw refuse(`The code of USDG changed. Refunds are paused until its rules have been reviewed again`);
    const wallet = this.#wallet;
    this.#assertClaims();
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
    const { chain } = this.config;
    const { terms } = this.#list;
    if (Number(parts[1]) !== chain.chainId || parts[2] !== asset || parts[3] !== payer) throw refuse("The key of this payment does not fit its terms");
    if (!isAddressEqual(asset as Address, chain.usdg)) throw refuse(`This payment was not made in ${chain.usdg}`);
    if (!terms.assets.includes(asset as Address)) throw refuse(`This payment was made in ${asset}, which is not a token that the operators approved`);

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
    if (!used) throw refuse(NOT_FOUND);
    const receipt = await rpc(client.getTransactionReceipt({ hash: used.transactionHash }));
    const match = receipt.status === "success" ? matchPayment(receipt.logs, { asset: address, payer: authorizer, payTo: getAddress(payTo), amount: BigInt(amountUnits as string), authorizationNonce: nonce }) : null;
    // What was registered can be false. What came in is what goes back, and only what came into a vault.
    const moved = match ? { to: getAddress(payTo), value: BigInt(amountUnits as string), logIndex: match.logIndex } : receipt.status === "success" ? authorizedTransfers(receipt.logs, address).find((t) => t.authorizationNonce === nonce && isAddressEqual(t.authorizer, authorizer))?.transfer : undefined;
    if (!moved || moved.value === 0n) throw refuse(`The chain shows something else than the record of this payment: nothing was moved, in ${receipt.transactionHash}`);
    if (!terms.vaults.some((vault) => isAddressEqual(vault, moved.to))) throw refuse(`This payment went to ${moved.to}, which is not a vault of CANON. There is nothing to refund, and the record of it is false`);
    return { key, payer: authorizer, asset: address, vault: getAddress(moved.to), amountUnits: moved.value.toString(), transactionHash: receipt.transactionHash, logIndex: moved.logIndex };
  }

  /** The payment on the chain, and our own record only as far as it says the same. */
  async #assertTaken(payment: PaymentRow): Promise<Original> {
    const original = await this.original(payment.authorizationKey);
    const same = isAddressEqual(original.payer, payment.payer as Address) && isAddressEqual(original.asset, payment.asset as Address) && original.amountUnits === unitsOf(payment);
    if (!same) throw refuse("Our own record of this payment says something else than the witness and the chain. Someone has changed it");
    return original;
  }

  /** Whether the witness decided for a refund, and the chain has none. What our own record says about either is not asked. */
  async #assertDue(payment: PaymentRow): Promise<Original> {
    this.#assertClaims();
    const [known] = await this.witness("SELECT decision, disproved FROM canon_witness.payment($1)", [payment.authorizationKey]);
    if (known?.decision !== "refund" && !known?.disproved) throw refuse(`Payment ${payment.id} is ${payment.status}, and the witness has no decision for a refund of it`);
    const original = await this.#assertTaken(payment);
    const row = await this.store.findRefund(payment.id);
    if (row && (await this.check(payment.id)).status === "refunded") throw refuse(`Payment ${payment.id} is refunded`);
    return original;
  }

  /** What both operators sign about a refund: the payment that it returns, and how. */
  content(original: Original): Hex {
    this.#assertClaims();
    return refundContent(original, this.#wallet, refundNonce(this.#list.deployment, original.key));
  }

  /** What two operators sign for the keepers, by this operator's own look at the witness, the chain and both journals. */
  async statement(key: string): Promise<{ statement: RefundRecord; journal: Journal }> {
    this.#assertClaims();
    const [known] = await this.witness("SELECT decision, disproved FROM canon_witness.payment($1)", [key]);
    const original = await this.original(key);
    const journal = await readBothJournals(this.#record());
    const about = journal.known.get(paymentId(key));
    // The payer showed the whole world that the response on record is none.
    if (known?.decision !== "refund" && !known?.disproved && !about?.unreadable) throw refuse(`The witness has no decision for a refund of this payment, but ${known?.decision ?? "none"}`);
    if (about?.refund) throw refuse("The keepers have a refund on record for this payment already");
    if (about?.response && !about.unreadable) throw refuse("The keepers have a response on record for this payment, so it cannot be refunded");
    return { statement: recordOf(original, this.#wallet, refundNonce(this.#list.deployment, key), journal.epoch), journal };
  }

  /** The first person. Returns the payment's key, and the hash of what there is to agree to. */
  async request(id: string): Promise<{ key: string; content: Hex }> {
    const payment = await this.#payment(id);
    return { key: payment.authorizationKey, content: this.content(await this.#assertDue(payment)) };
  }

  /** Two valid signatures of exactly this refund, from the list's wallet. What any database says about it is not asked. */
  #assertAgreed(original: Original): string[] {
    const agreed = this.operators.refund(original.key, this.content(original));
    if (!agreed) throw refuse("Two people have to agree first, with their signatures: one runs `refunds request`, and another `witness approve`. An approval for another wallet, or by a key that was revoked, does not count");
    return agreed;
  }

  /** One nonce protects one wallet. So no wallet before this one may have used it, or still be able to. */
  async #assertUnpaidBefore(original: Original): Promise<void> {
    const [known] = await this.witness<{ others: string[] }>("SELECT others FROM canon_witness.refund_approval($1)", [original.key]);
    const before = new Set([...this.operators.wallets.map(({ address }) => address), ...(known?.others ?? [])].map((w) => w.toLowerCase()).filter((w) => /^0x[0-9a-f]{40}$/.test(w)));
    before.delete(this.#wallet);
    if (!before.size) return;
    const { client } = this.chain;
    const final = await rpc(client.getBlock({ blockTag: "finalized" }));
    if (final.timestamp < BigInt(Math.ceil(this.operators.wallets.at(-1)!.since) + VALID_SECONDS)) throw refuse("The refund wallet changed less than a day ago, and what the old one signed may still be valid. Wait until it has expired");
    for (const wallet of before)
      if (await rpc(client.readContract({ address: original.asset, abi: usdgAbi, functionName: "authorizationState", args: [wallet as Address, refundNonce(this.#list.deployment, original.key)], blockNumber: final.number })))
        throw refuse(`An earlier refund wallet, ${wallet}, has used the authorization of this refund. Do not pay it again: look at what it was used for`);
  }

  /**
   * What the multisig has to sign, once two people have agreed. If an earlier one expired unused, this is the same
   * refund with a later expiry, and with the same nonce.
   */
  async prepare(id: string): Promise<{ row: RefundRow; typed: ReturnType<Refunds["typedData"]> }> {
    const wallet = await this.#assertAllowed();
    const payment = await this.#payment(id);
    const original = await this.#assertDue(payment);
    const [requestedBy, approvedBy] = this.#assertAgreed(original) as [string, string];
    await this.#assertUnpaidBefore(original);
    if (this.#list.terms.register) await assertRefundPublic(this.#record(), original, wallet, this.#list);
    const nonce = refundNonce(this.#list.deployment, payment.authorizationKey);
    let before = await this.store.findRefund(id);
    if (before && !isAddressEqual(before.wallet as Address, wallet)) {
      if ((await refundFate(this.chain, payment, before)).is !== "expired") throw refuse(`This was to be paid from ${before.wallet}, and that is not known to have expired`);
      before = await this.store.moveRefund(before, { wallet, requestedBy, approvedBy, status: "approved", signature: null, reportedHash: null, validBefore: now() + VALID_SECONDS, note: "an earlier wallet's authorization expired unused" });
    }
    const row = before ?? (await this.store.startRefund({ paymentId: id, wallet, nonce, requestedBy, approvedBy, validBefore: now() + VALID_SECONDS }));
    if (!row || row.nonce !== nonce) throw refuse("Someone else is working on this refund, or its record was changed");
    // Our records may be older than the chain, so ask it, even about a refund that seems new.
    const after = await this.check(id);
    if (after.status !== "approved") throw refuse(`This refund is ${after.status}${after.note ? `: ${after.note}` : ""}`);
    const left = after.validBefore - now();
    const fresh = left < VALID_SECONDS / 2 || left > VALID_SECONDS ? await this.store.moveRefund(after, { validBefore: now() + VALID_SECONDS }) : after;
    if (!fresh) throw refuse("Someone else is working on this refund");
    return { row: fresh, typed: this.typedData(payment, fresh) };
  }

  typedData(payment: PaymentRow, refund: RefundRow) {
    const { env, chain } = this.config;
    return {
      domain: { name: env.X402_ASSET_NAME, version: env.X402_ASSET_VERSION, chainId: chain.chainId, verifyingContract: payment.asset as Address },
      types: TRANSFER_WITH_AUTHORIZATION, primaryType: "TransferWithAuthorization",
      message: { from: refund.wallet as Address, to: payment.payer as Address, value: BigInt(unitsOf(payment)), validAfter: 0n, validBefore: BigInt(refund.validBefore), nonce: refund.nonce as Hex },
    } as const;
  }

  /** Checks the multisig's signature and saves it, before anyone sees what to submit. */
  async sign(id: string, signature: Hex): Promise<Hex> {
    await this.#assertAllowed();
    const [payment, row] = [await this.#payment(id), await this.store.findRefund(id)];
    if (row?.status !== "approved") throw refuse(`This refund is ${row?.status ?? "not started"}, not approved`);
    const original = await this.#assertDue(payment);
    // What the owners signed has to be what was agreed, whatever became of our record since.
    this.#assertAgreed(original);
    if (this.#list.terms.register) await assertRefundPublic(this.#record(), original, this.#wallet, this.#list);
    if (!isAddressEqual(row.wallet as Address, this.#wallet) || row.nonce !== refundNonce(this.#list.deployment, payment.authorizationKey)) throw refuse("The record of this refund says something else than two people agreed to");
    const typed = this.typedData(payment, row);
    if (row.validBefore <= now()) throw refuse("This expired before it was signed. Prepare it again");
    if (row.validBefore > now() + VALID_SECONDS) throw refuse("This would be valid for more than a day. Someone has changed its record");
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
    this.#assertClaims();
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

  /** Why the refund wallet cannot be changed yet: everything that the old one may have signed has to be paid or expired. */
  async walletInUse(): Promise<string | null> {
    this.#assertClaims();
    for (const { key } of this.operators.refunds) {
      const payment = await this.store.findPayment({ authorizationKey: key });
      const row = payment && (await this.store.findRefund(payment.id));
      if (!row) continue; // Nothing was ever prepared for the owners.
      const fate = await refundFate(this.chain, payment, row);
      if (fate.is !== "paid" && fate.is !== "expired") return `the refund of payment ${payment.id} is ${fate.is === "other" ? fate.why : "neither paid nor expired"}`;
    }
    return null;
  }

  /**
   * Whether the chain agrees with a decision that the witness has on record. This is what finds a decision that an API
   * made up, so operators run it every day. `early`: a response is sent before its payment is final, so ask again later.
   */
  async audit(key: string, decision: string): Promise<{ is: "right" | "early" } | { is: "wrong"; why: string }> {
    const wrong = (why: string) => ({ is: "wrong", why }) as const;
    const [known] = await this.witness("SELECT valid_before, terms FROM canon_witness.payment($1)", [key]);
    const problem = await this.original(key).then(({ vault, amountUnits }) => {
      const [, , payTo, units] = (known?.terms ?? "").split(",");
      // It came in, so calling it void is wrong. But a response is only for what was agreed.
      return decision !== "response" || (payTo === vault.toLowerCase() && units === amountUnits) ? null : `The chain shows something else than the record of this payment: ${amountUnits} units to ${vault}`;
    }, (error: unknown) => {
      if (error instanceof CanonError && error.code === "INVALID_REQUEST") return error.message;
      throw error;
    });
    if (problem === null) return decision === "void" ? wrong("It was called void, and the chain shows that it was made") : { is: "right" };
    const [, asset, payer, nonce] = /^eip155:\d+:(0x[0-9a-f]{40}):(0x[0-9a-f]{40}):(0x[0-9a-f]{64})$/.exec(key) ?? [];
    if (!nonce || !known) return wrong("The witness's record of this payment cannot be read");
    const { client } = this.chain;
    const final = await rpc(client.getBlock({ blockTag: "finalized" }));
    const expired = final.timestamp >= BigInt(known.valid_before as string);
    if (decision === "response") return problem === NOT_FOUND && !expired ? { is: "early" } : wrong(problem);
    if (decision !== "void") return wrong(problem);
    // Used for something else is as good as expired: it cannot be made any more.
    const used = await rpc(client.readContract({ address: asset as Address, abi: usdgAbi, functionName: "authorizationState", args: [payer as Address, nonce as Hex], blockNumber: final.number }));
    return used || expired ? { is: "right" } : wrong("It was called void, and no finalized block says that it can no longer be made");
  }

  /**
   * What two operators sign who say that a payment can never be made any more: why, as two providers of their own have it.
   * The checker has to find the same before it is so.
   */
  async neverMade(chains: ChainContext[], key: string): Promise<{ content: Hex; reason: string }> {
    this.#assertClaims();
    const [known] = await this.witness("SELECT terms, valid_before FROM canon_witness.payment($1)", [key]);
    const claim = known && claimOf(key, known.terms as string, Number(known.valid_before));
    if (!claim || claim.chainId !== this.#list.chainId || !this.#list.terms.assets.includes(claim.asset as Address)) throw refuse("The witness's record of this payment cannot be read, or is about another chain or token");
    const verdict = await judge(chains, claim, { code: this.config.env.NODE_ENV === "production" ? REVIEWED_USDG_CODE : this.reviewedCode, vaults: this.operators.vaults });
    if (verdict.is === "waiting" || verdict.is === "unclear") throw refuse(`Nothing can be said about this payment yet: ${verdict.why}`);
    if (verdict.is !== "never") throw refuse(`This payment was made, in ${verdict.place.transactionHash}`);
    return { reason: verdict.reason, content: contentHash(canonicalJson({ key, void: verdict.reason, transactionHash: verdict.place.transactionHash ?? null })) };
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

/**
 * What each owner of the multisig checks before signing, with nothing from CANON but the list of operators whose hash
 * they know: that this returns one finalized payment into a vault of CANON, whole, to whoever made it, and only once.
 */
export async function checkBeforeSigning(chain: ChainContext, list: OperatorList, { key, transactionHash, typed, reviewedCode = REVIEWED_USDG_CODE, record = null }: { key: string; transactionHash: Hex; typed: any; reviewedCode?: Hex; record?: OnRecord | null }): Promise<Original> {
  await chain.assertChain();
  const { client } = chain;
  const parts = /^eip155:(\d+):(0x[0-9a-f]{40}):(0x[0-9a-f]{40}):(0x[0-9a-f]{64})$/.exec(key);
  if (!parts || Number(parts[1]) !== list.chainId || list.chainId !== chain.config.chainId) throw refuse("This payment is not of this chain");
  const [asset, payer, nonce] = [parts[2] as Address, parts[3] as Address, parts[4] as Hex];
  if (!list.terms.assets.includes(asset)) throw refuse("The payment was made in a token that the operators did not approve");
  if ((await usdgCode(client, asset)) !== reviewedCode) throw refuse("The code of USDG is not the one whose rules were reviewed");
  const [final, receipt] = [await rpc(client.getBlock({ blockTag: "finalized" })), await rpc(client.getTransactionReceipt({ hash: transactionHash }))];
  if (receipt.status !== "success" || receipt.blockNumber > final.number) throw refuse("That transaction is not in a finalized block");
  const paid = authorizedTransfers(receipt.logs, getAddress(asset)).find((t) => t.authorizationNonce.toLowerCase() === nonce)?.transfer;
  if (!paid || !isAddressEqual(paid.from, payer)) throw refuse("That transaction does not have this payment");
  if (!list.terms.vaults.some((vault) => isAddressEqual(vault, paid.to))) throw refuse(`This payment went to ${paid.to}, which is not a vault of CANON`);
  const { terms: { refundWallet: wallet } } = list;
  const { domain, primaryType, types, message: m } = typed ?? {};
  const expected = { from: wallet, to: payer, value: String(paid.value), validAfter: "0", nonce: refundNonce(list.deployment, key) };
  if (!wallet || primaryType !== "TransferWithAuthorization" || canonicalJson(types?.TransferWithAuthorization ?? null) !== canonicalJson(TRANSFER_WITH_AUTHORIZATION.TransferWithAuthorization) || Number(domain?.chainId) !== list.chainId || String(domain?.verifyingContract).toLowerCase() !== asset)
    throw refuse("What there is to sign is not a transfer of this token from the refund wallet");
  for (const [field, value] of Object.entries(expected)) if (String(m?.[field]).toLowerCase() !== value) throw refuse(`${field} is ${m?.[field]}, and should be ${value}`);
  if (!(Number(m.validBefore) > now() && Number(m.validBefore) <= now() + VALID_SECONDS)) throw refuse("It has to expire within a day");
  if (await rpc(client.readContract({ address: asset, abi: usdgAbi, functionName: "authorizationState", args: [wallet, expected.nonce as Hex] }))) throw refuse("This refund was paid already, or its authorization was cancelled");
  const original = { key, payer: getAddress(payer), asset: getAddress(asset), vault: paid.to, amountUnits: String(paid.value), transactionHash: receipt.transactionHash, logIndex: paid.logIndex };
  if (list.terms.register) {
    if (!record) throw refuse("The operators have named keepers. Set KEEPER_URLS and RPC_URL_SECOND, so that you can see for yourself that no response was recorded for this payment");
    await assertRefundPublic(record, original, wallet, list);
  }
  return original;
}
