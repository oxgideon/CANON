// Somebody with the API's and the checker's keys, and two operators who believe whatever they are told.
import { type Confirmation, type KeeperAnswer, type Proposal, type ReleasedEnvelope, type Statement, MAX_APPROVAL_SECONDS, approvalTypedData, canonicalJson, contentHash, createChain, journalTypedData, listText, paymentId, proposalHash, randomNonce, readRegister, refundNonce, sealText, tagOf } from "@canon/core";
import type { Hex } from "viem";
import { loadConfig } from "../../src/config.js";
import { recordOf } from "../../src/refunds.js";
import type { Payment } from "../attacks/client.js";
import { USDG, accounts } from "../harness.js";
import { checkerKey, keys, seconds } from "./operators.js";
import type { World } from "./world.js";

export async function createIntruder(world: World) {
  const { keepers, list, chain } = world;
  const [first] = keepers.clients;
  const place = { deployment: list.deployment, chainId: list.chainId };
  const { client } = createChain({ ...loadConfig({}).chain, rpcUrl: chain.rpcUrl });
  const state = async () => (await first.state().catch(() => null)) ?? { seq: 1, head: contentHash("x"), epoch: 1, outcomes: contentHash("") };
  const agree = async <T extends object>(action: string, target: string, statement: T) => {
    const { seq, head } = await state();
    const approval = { ...place, action, target, content: contentHash(canonicalJson(statement)), seq, head, listVersion: list.version, listHash: contentHash(listText(list)), requestId: randomNonce() as Hex, issuedAt: seconds(), expiresAt: seconds() + MAX_APPROVAL_SECONDS };
    const signatures = Object.fromEntries(await Promise.all(["alice", "bob"].map(async (who) => [who, await keys[who]!.signTypedData(approvalTypedData(approval))])));
    return { approval, signatures, statement };
  };
  return {
    /** Another text for a payment that has a response already. */
    async respond(p: Payment, { release: _, ...was }: ReleasedEnvelope): Promise<KeeperAnswer<object>> {
      const text = canonicalJson({ ...was, notes: ["another"] });
      const { seq, head, epoch } = await state();
      const payment = paymentId(p.key);
      const sealed = await sealText(text, p.headers["x-canon-retrieval-nonce"] as Hex, payment);
      const proposal: Proposal = { request: randomNonce() as Hex, epoch, payment, endpoint: "/v1/wallet/state", content: contentHash(text), cipher: contentHash(sealed), seq, head, issuedAt: seconds(), expiresAt: seconds() + 300 };
      const confirmation: Confirmation = { proposal: proposalHash(place, proposal), payment, content: proposal.content, transaction: was.attestation.paymentTransactionHash as Hex, epoch, expiresAt: proposal.expiresAt };
      const answer = await first.respond({
        key: p.key, proposal, confirmation, apiSignature: await accounts.oracle.signTypedData(journalTypedData("Proposal", place, proposal) as never), checkerSignature: await checkerKey.signTypedData(journalTypedData("Confirmation", place, confirmation) as never),
      }, sealed).catch((error: Error) => ({ ok: false as const, waits: true, why: error.message }));
      // The one that is on record already comes back, and that is no second one.
      return answer.ok && answer.bundle.proposal.content !== proposal.content ? { ok: false, waits: false, why: "another response is on record" } : answer;
    },
    async refund(p: Payment): Promise<KeeperAnswer<object>> {
      const { from, nonce } = p.payload.payload.authorization;
      const { epoch } = await state();
      const row = await world.primary.sql<{ transaction_hash: Hex }>("SELECT transaction_hash FROM payments WHERE lower(authorization_nonce) = lower($1)", [nonce]).catch(() => []);
      const [used] = await client.getContractEvents({ address: USDG, abi: [{ type: "event", name: "AuthorizationUsed", inputs: [{ name: "authorizer", type: "address", indexed: true }, { name: "nonce", type: "bytes32", indexed: true }] }] as const, eventName: "AuthorizationUsed", args: { authorizer: from, nonce }, fromBlock: 0n });
      const transactionHash = used?.transactionHash ?? row[0]!.transaction_hash;
      await chain.test.mine({ blocks: 3 });
      const { logs } = await client.getTransactionReceipt({ hash: transactionHash });
      const statement = recordOf({ key: p.key, payer: from, asset: USDG, vault: chain.vault, amountUnits: "2000", transactionHash, logIndex: Number(logs.at(-1)!.logIndex) }, world.refundWallet, refundNonce(list.deployment, p.key), epoch);
      return first.refund(await agree("record", p.key, statement)).catch((error: Error) => ({ ok: false as const, waits: true, why: error.message }));
    },
    async publicOutcomes(p: Payment): Promise<string[]> {
      const { rules } = keepers.running[0]!.keeper.journal;
      const { entries } = await readRegister(client as never, rules, { toBlock: await client.getBlockNumber({ cacheTime: 0 }) });
      const tag = tagOf(list.deployment, paymentId(p.key));
      return entries.flatMap(({ kind, outcomes }) => outcomes.filter((o) => o.tag === tag).map(() => String(kind)));
    },
    /** What two operators do after they have looked. The checker's key signs here, or the real checker does. */
    async reopen(checkerUrl?: string): Promise<KeeperAnswer<object>> {
      const { epoch, seq, head, outcomes } = await first.state();
      const { lost, unexplained } = await keepers.running[0]!.keeper.missing();
      const statement: Statement = { outcomes, epoch, lost, ignored: unexplained };
      const agreed = await agree("reopen", String(epoch), statement);
      const message = { statement: contentHash(canonicalJson(statement)), epoch, seq, head, outcomes };
      if (!checkerUrl) return first.reopen({ ...agreed, checkerSignature: await checkerKey.signTypedData(journalTypedData("Reopen", place, message) as never) });
      const answer = (await (await fetch(`${checkerUrl}/reopen`, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(agreed) })).json()) as { done: boolean; why: string; checkerSignature: Hex };
      return answer.done ? first.reopen({ ...agreed, checkerSignature: answer.checkerSignature }) : { ok: false, waits: false, why: answer.why };
    },
  };
}
