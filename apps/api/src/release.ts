import { type Bundle, CanonError, type CanonicalEnvelope, type ChainContext, type KeeperAnswer, type KeeperClient, type PaidCheck, type PaymentBinding, type Proposal, type Reader, type Recorded, type Release, type Rule, canonicalJson, contentHash, followLists, journalTypedData, keeperClient, openText, paymentId, paymentNonce, randomNonce, sealText, verifyPaidResponse } from "@canon/core";
import type { FastifyBaseLogger } from "fastify";
import type { Hex, LocalAccount } from "viem";
import type { Pin } from "./authority.js";
import type { PaymentRow } from "./db/store.js";

/** What the checker is asked before the keepers record a response. */
export interface ReleaseRequest {
  key: string;
  proposal: Proposal;
  apiSignature: Hex;
  text: string;
  sealed: string;
  binding: Pick<PaymentBinding, "api" | "deployment" | "epoch">;
  secret: Hex;
}
export type ReleaseAnswer = { done: true; bundle: Bundle } | { done: false; waits: boolean; why: string };
export interface ReleaseOptions {
  keepers: [KeeperClient, KeeperClient];
  pin: Pin;
  signer: LocalAccount;
  /** The checker, which has to sign as well. */
  confirm(request: ReleaseRequest): Promise<ReleaseAnswer>;
  chain: ChainContext;
  log: FastifyBaseLogger;
  /** Whether there are records from before there were keepers. */
  hasLegacy(): Promise<boolean>;
}

const LISTS_MS = 30_000;
const PROPOSAL_SECONDS = 300;
/** How long one request waits until a response is public. */
const PUBLIC_MS = 20_000;
const waiting = (why: string) => new CanonError("PAYMENT_IN_PROGRESS", `This payment was taken, and its response is on record. It is sent once both keepers have it and it is public. Retry with the same payment: ${why}`);

/**
 * Has the decided response recorded by both keepers and made public. Until that is done it does not count, so nothing is
 * sent. Nothing here can make a false one count: the checker and both keepers look for themselves.
 */
export class Releaser {
  #rules: { at: number; rules: Promise<Rule[]> } | null = null;
  #ready: Promise<void> | null = null;
  /** The archive that both keepers were seen to have. */
  #archived: string | null = null;
  constructor(readonly options: ReleaseOptions) {}

  /** The operators' lists, as the first keeper has them. Each is checked from the one in this API's own settings. */
  rules(): Promise<Rule[]> {
    if (!this.#rules || Date.now() - this.#rules.at > LISTS_MS) {
      const rules = this.options.keepers[0].lists().then((lists) => followLists(this.options.pin, lists));
      this.#rules = { at: Date.now(), rules };
      rules.catch(() => (this.#rules = null));
    }
    return this.#rules.rules;
  }

  /** Before anyone is charged: both keepers answer, neither is stopped, and both have the same history and list. Requests at the same moment share one look. */
  ready(): Promise<void> {
    this.#ready ??= this.#check().finally(() => (this.#ready = null));
    return this.#ready;
  }
  async #check(): Promise<void> {
    const no = (why: string, cause?: unknown) => new CanonError("UPSTREAM_UNAVAILABLE", `Payments are not taken now, because ${why}`, { cause });
    const [one, two] = this.options.keepers;
    // The second one first: it is never ahead of what the first has a moment later.
    const { first, second } = await (async () => {
      const second = await two.state();
      return { first: await one.state(), second };
    })().catch((error) => {
      throw no("a keeper cannot be reached", error);
    });
    if (first.frozen !== null || second.frozen !== null) throw no("the keepers were stopped");
    if (first.waits || second.waits) throw no((first.waits ?? second.waits) as string);
    if (first.number !== 1 || second.number !== 2 || first.deployment !== second.deployment || first.epoch !== second.epoch || first.listHash !== second.listHash || second.seq > first.seq || (first.seq === second.seq && first.head !== second.head)) throw no("the two keepers do not have the same history");
    const rules = await this.rules().catch((error) => {
      throw no("the keepers have another list of operators than this API trusts", error);
    });
    const list = rules.at(-1)?.list;
    if (list?.terms.register?.api !== this.options.signer.address.toLowerCase()) throw no("the operators did not approve this API's key");
    if (!list.terms.archive && (await this.options.hasLegacy())) throw no("the operators have not approved an archive of what was decided before there were keepers");
    const { archive } = list.terms;
    if (archive && this.#archived !== archive) {
      const [a, b] = await Promise.all(this.options.keepers.map((keeper) => keeper.archive(archive as Hex))).catch((error) => {
        throw no("a keeper cannot be reached", error);
      });
      if (!a || !b) throw no("the keepers do not have the archive of what was decided before them");
      this.#archived = archive;
    }
  }

  /** The secret behind a payment opens its text, so a payment that was not made from one can get no response. */
  isBound = (row: Pick<PaymentRow, "authorizationNonce">, binding: PaymentBinding | undefined, secret: string | undefined): boolean =>
    !!secret && typeof binding?.api === "string" && typeof binding.deployment === "string" && typeof binding.epoch === "string" && paymentNonce(binding, secret) === row.authorizationNonce;

  /**
   * The text that is on record for a payment already, opened with the payer's secret. Our own records and the witness can
   * have lost it. Then it has to be the very same again, and never another one.
   */
  async recorded(key: string, secret: Hex): Promise<string | null> {
    const [first] = this.options.keepers;
    const payment = paymentId(key);
    const [state, known, sealed] = await Promise.all([first.state(), first.recorded(payment), first.text(payment)]).catch(() => {
      throw waiting("a keeper cannot be reached");
    });
    if (!known.ok) {
      if (state.frozen !== null) throw waiting("the keepers were stopped");
      return null;
    }
    const text = sealed && (await openText(sealed, secret, payment).catch(() => null));
    if (!text || contentHash(text) !== known.bundle.proposal.content) throw new CanonError("PAYMENT_HELD", "The keepers have a response on record for this payment that cannot be read, so the operator has to look at it");
    return text;
  }

  /** False only if the chain says that the entry is gone. A reorganization can have taken it out, and then it goes in again as another transaction. */
  isPublic = ({ register }: Release): Promise<boolean> =>
    this.options.chain.client.getTransactionReceipt({ hash: register.transaction }).then(() => true, (error: Error) => error.name !== "TransactionReceiptNotFoundError");

  async release(row: PaymentRow, binding: PaymentBinding, secret: Hex): Promise<Release> {
    const [first, second] = this.options.keepers;
    const text = canonicalJson(JSON.parse(row.envelope as string));
    const [key, content] = [row.authorizationKey, contentHash(text)];
    const payment = paymentId(key);
    const need = <T>(answer: KeeperAnswer<T>): T => {
      if (answer.ok) return answer;
      this.options.log[answer.waits ? "warn" : "error"]({ payment: row.id, why: answer.why }, "a response could not be released");
      if (answer.waits) throw waiting("a keeper waits");
      throw new CanonError("PAYMENT_HELD", `A keeper refuses the response of this payment, so the operator has to look at it. Payment ${row.id}, authorization nonce ${row.authorizationNonce}`);
    };
    let recorded = await first.recorded(payment);
    if (!recorded.ok && recorded.waits) {
      const { bundle, sealed } = await this.#bundle({ key, payment, content, text, binding, secret, endpoint: row.endpoint });
      recorded = await first.respond(bundle, sealed);
    }
    const mine = need<Recorded>(recorded);
    if (mine.bundle.proposal.content !== content) need({ ok: false, waits: false, why: "another response is on record at the keepers" });
    const other = need(await second.recorded(payment));
    const until = Date.now() + PUBLIC_MS;
    let place = mine.register ?? other.register;
    while (!place) {
      if (Date.now() > until) throw waiting("it is not public yet");
      await new Promise((resolve) => setTimeout(resolve, 150));
      place = need(await first.recorded(payment)).register;
    }
    const release: Release = { bundle: mine.bundle, receipt: mine.receipt, signatures: [mine.signature, other.signature], register: place };
    // Never deliver anything that a client's own check would refuse.
    const check = await this.verify({ ...(JSON.parse(text) as CanonicalEnvelope), release }, row.transactionHash);
    if (check.status === "payment not verified") throw waiting(check.reason);
    if (check.status === "invalid") need({ ok: false, waits: false, why: `it does not pass the payer's own check: ${check.reason}` });
    return release;
  }

  async #bundle({ key, payment, content, text, binding, secret, endpoint }: { key: string; payment: Hex; content: Hex; text: string; binding: PaymentBinding; secret: Hex; endpoint: string }): Promise<{ bundle: Bundle; sealed: string }> {
    const { confirm, keepers, signer } = this.options;
    const state = await keepers[0].state().catch(() => {
      throw waiting("a keeper cannot be reached");
    });
    const sealed = await sealText(text, secret, payment);
    const now = Math.floor(Date.now() / 1000);
    const proposal: Proposal = { request: randomNonce() as Hex, epoch: state.epoch, payment, endpoint, content, cipher: contentHash(sealed), seq: state.seq, head: state.head, issuedAt: now, expiresAt: now + PROPOSAL_SECONDS };
    const { deployment, chainId } = state;
    const apiSignature = await signer.signTypedData(journalTypedData("Proposal", { deployment, chainId }, proposal) as never);
    const answer = await confirm({ key, proposal, apiSignature, text, sealed, binding: { api: binding.api, deployment: binding.deployment, epoch: binding.epoch }, secret });
    if (answer.done) return { bundle: answer.bundle, sealed };
    this.options.log[answer.waits ? "warn" : "error"]({ key, why: answer.why }, "the checker does not confirm a response for the keepers");
    if (answer.waits) throw waiting("the checker waits");
    throw new CanonError("PAYMENT_HELD", "The payment checker does not confirm this response, so the operator has to look at it");
  }

  /** The same check that a payer makes, with this API's own provider. It proves nothing to anyone else. */
  verify = async (response: unknown, transaction?: string | null): Promise<PaidCheck> => {
    let rules: Rule[];
    try {
      rules = await this.rules();
    } catch {
      return { status: "payment not verified", reason: "the list of operators cannot be read" };
    }
    return verifyPaidResponse(response, { rules, client: this.options.chain.client as Reader, ...(transaction && { transaction }) });
  };
}
export const keepersAt = (urls: readonly [string, string]) => urls.map((url) => keeperClient(url)) as [KeeperClient, KeeperClient];
