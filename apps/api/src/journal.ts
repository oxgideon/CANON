import { type Agreed, type Approval, type Archive, type Freeze, type Journal, type KeeperClient, MAX_APPROVAL_SECONDS, type OperatorList, type PublishedList, type RefundRecord, type Statement, approvalProblem, approvalTypedData, canonicalJson, contentHash, isActive, journalTypedData, listText, randomNonce, readJournal, readRegister, signerOf } from "@canon/core";
import type { Hex } from "viem";
import type { SignedEntry } from "./authority.js";
import type { Store, WitnessEntry } from "./db/store.js";
import { type OnRecord, type Refunds } from "./refunds.js";

/**
 * What operators do at the keepers. Two of them sign the same message, each after a look of their own, and hand it from one
 * to the other as a file. The keepers check all of it again, so it does not matter who sends it in the end.
 */
export type Draft =
  | { step: "record"; agreed: Agreed<RefundRecord> }
  | { step: "reopen"; agreed: Agreed<Statement> }
  | { step: "stop"; message: Freeze; place: { deployment: string; chainId: number }; signature: Hex | null };

const approval = (journal: Journal, action: "record" | "reopen", target: string, statement: object, now = Math.floor(Date.now() / 1000)): Approval => ({
  ...journal.place, action, target, content: contentHash(canonicalJson(statement)), seq: journal.seq, head: journal.head, listVersion: journal.list.version, listHash: contentHash(listText(journal.list)),
  requestId: randomNonce() as Hex, issuedAt: now, expiresAt: now + MAX_APPROVAL_SECONDS,
});

export async function draftRecord(refunds: Refunds, key: string): Promise<Draft> {
  const { statement, journal } = await refunds.statement(key);
  return { step: "record", agreed: { approval: approval(journal, "record", key, statement), signatures: {}, statement } };
}
/** What has to be agreed about before a stopped journal goes on: the outcomes that only the public register still has. */
export async function draftReopen({ keepers, chains, pin }: OnRecord): Promise<Draft> {
  const { journal } = await readJournal(keepers[0], pin);
  if (journal.frozen === null) throw new Error("The keepers were not stopped");
  const found: string[] = [];
  let result: ReturnType<Journal["compare"]> | undefined;
  for (const chain of chains) {
    await chain.assertChain();
    result = journal.compare((await readRegister(chain.client, journal.rules, { toBlock: await chain.client.getBlockNumber({ cacheTime: 0 }) })).entries);
    found.push(canonicalJson(result));
  }
  if (!result || found[0] !== found[1]) throw new Error("Refused: the two providers show different entries of the public register. Try again, and find out why if it stays so");
  const statement: Statement = { outcomes: journal.outcomes, epoch: journal.epoch, lost: result.lost, ignored: result.unexplained };
  return { step: "reopen", agreed: { approval: approval(journal, "reopen", String(journal.epoch), statement), signatures: {}, statement } };
}
export async function draftStop(keeper: KeeperClient, reason: string): Promise<Draft> {
  const { deployment, chainId, epoch } = await keeper.state();
  return { step: "stop", message: { request: randomNonce() as Hex, epoch, reason }, place: { deployment, chainId }, signature: null };
}
export const typedDataOf = (draft: Draft) => (draft.step === "stop" ? journalTypedData("Freeze", draft.place, draft.message) : approvalTypedData(draft.agreed.approval));

/** Adds one operator's signature, after that operator's own look gave the same. */
export async function cosign(draft: Draft, signature: string, { list, look }: { list: OperatorList; look: (draft: Exclude<Draft, { step: "stop" }>) => Promise<object> }): Promise<{ draft: Draft; complete: boolean }> {
  const signer = await signerOf(typedDataOf(draft), signature);
  const me = list.operators.find(({ key }) => key === signer);
  if (!me || !isActive(me, Date.now() / 1000)) throw new Error("Refused: this is not a signature of this message by an operator who can approve anything now");
  if (draft.step === "stop") return { draft: { ...draft, signature: signature as Hex }, complete: true };
  const { agreed } = draft;
  const own = await look(draft);
  if (canonicalJson(own) !== canonicalJson(agreed.statement) || agreed.approval.content !== contentHash(canonicalJson(own))) throw new Error("Refused: your own look gives something else than was asked for");
  if (Object.hasOwn(agreed.signatures, me.person)) throw new Error("Refused: another person has to approve this");
  const signatures = { ...agreed.signatures, [me.person]: signature };
  if (Object.keys(signatures).length > 1) {
    const problem = await approvalProblem(agreed.approval, signatures, { current: list, at: Date.now() / 1000 });
    if (problem) throw new Error(`Refused: ${problem}`);
  }
  return { draft: { ...draft, agreed: { ...agreed, signatures } } as Draft, complete: Object.keys(signatures).length === 2 };
}

/** Hands a complete draft to the first keeper. A stopped journal goes on only if the checker signs as well. */
export async function hand(draft: Draft, keeper: KeeperClient, checkerUrl: string | undefined): Promise<string> {
  const ask = async () => {
    if (draft.step === "stop") return keeper.freeze({ message: draft.message, signature: draft.signature as Hex });
    if (draft.step === "record") return keeper.refund(draft.agreed);
    if (!checkerUrl) throw new Error("Set CHECKER_URL: the checker has to find the same outcomes at the witness");
    const answer = await fetch(`${checkerUrl.replace(/\/$/, "")}/reopen`, { method: "POST", redirect: "error", signal: AbortSignal.timeout(60_000), headers: { "content-type": "application/json" }, body: JSON.stringify(draft.agreed) });
    const checked = (await answer.json()) as { done: true; checkerSignature: Hex } | { done: false; why: string };
    if (!checked.done) throw new Error(`Refused by the checker: ${checked.why}`);
    return keeper.reopen({ ...draft.agreed, checkerSignature: checked.checkerSignature });
  };
  const answer = await ask();
  if (!answer.ok) throw new Error(`${answer.waits ? "Not yet" : "Refused"} by the first keeper: ${answer.why}`);
  return { stop: "The keepers are stopped. Nothing is recorded until two operators and the checker let them go on", record: "The refund is on record. Once a finalized block has it in the public register, it can be prepared", reopen: "The journal goes on" }[draft.step];
}

/** Gives the keepers every list that the witness has and they have not. */
export async function publishLists(keeper: KeeperClient, lists: ReadonlyMap<number, string>, signed: readonly SignedEntry[]): Promise<number> {
  const known = new Set((await keeper.lists()).map(({ document }) => contentHash(document)));
  const first = Math.min(...[...lists].filter(([, document]) => known.has(contentHash(document))).map(([version]) => version));
  if (!Number.isFinite(first)) throw new Error("The keepers have none of these lists");
  let given = 0;
  for (const [version, document] of [...lists].sort(([a], [b]) => a - b)) {
    if (version <= first || known.has(contentHash(document))) continue;
    const by = signed.find(({ message }) => (message.action === "list" || message.action === "recover") && message.content === contentHash(document));
    if (!by) throw new Error(`Nobody signed list ${version}`);
    const published: PublishedList = { document, approval: by.message, signatures: by.signatures };
    const answer = await keeper.list(published);
    if (!answer.ok) throw new Error(`The first keeper does not take list ${version}: ${answer.why}`);
    given++;
  }
  return given;
}

/**
 * Everything from before there were keepers: each response that was ever signed, and each decision. Two operators approve
 * its hash with the list that names the keepers. What does not fit together is for people to find out, so it stops here.
 */
export async function makeArchive(list: Pick<OperatorList, "deployment" | "chainId">, decided: ReadonlyMap<string, "response" | "refund" | "void">, store: Pick<Store, "legacyCalls">): Promise<{ archive: Archive; notes: string[] }> {
  const rows = await store.legacyCalls();
  const [wrong, notes, answered]: [string[], string[], Set<string>] = [[], [], new Set()];
  for (const { key } of rows) {
    if (key === null) continue;
    answered.add(key);
    if (decided.get(key) !== "response") wrong.push(`${key} has a response in our own records, and the witness has ${decided.get(key) ?? "no decision"}`);
  }
  if (wrong.length) throw new Error(`Refused: our own records contradict the witness, so nothing can be archived. People have to look at it first:\n${wrong.join("\n")}`);
  for (const [key, what] of decided) if (what === "response" && !answered.has(key)) notes.push(`${key}: a response was decided on, and our own records do not have it, so it will not count as genuine`);
  const order = (values: Iterable<string>) => [...new Set(values)].sort((a, b) => (a < b ? -1 : 1));
  return {
    archive: {
      format: "CANON archive/1", deployment: list.deployment, chainId: list.chainId, responses: order(rows.map(({ signature }) => contentHash(signature))) as Hex[], signers: order(rows.map(({ signer }) => signer.toLowerCase())),
      decisions: [...decided].sort(([a], [b]) => (a < b ? -1 : 1)),
    }, notes,
  };
}
/** What became of each payment, from a history that was checked. A void one that two operators disproved can be refunded. */
export function decisionsIn(decided: Map<string, "response" | "refund" | "void">, { kind, key, data }: Pick<WitnessEntry, "kind" | "key" | "data">): void {
  if (kind === "decide") decided.set(key, data.split(" ")[0] as "response");
  if (kind === "disprove") decided.set(key, "refund");
}
