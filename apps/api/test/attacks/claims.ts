import type { Hex } from "viem";
import { usdgAbi } from "../../src/contracts.js";
import { type Chain, USDG } from "../harness.js";
import type { Payment } from "./client.js";

/** What the chain itself says about an authorization. Asks neither CANON nor its database. */
export async function truth(chain: Chain, { payload }: Payment) {
  const { from, nonce, validBefore } = payload.payload.authorization as { from: Hex; nonce: Hex; validBefore: string };
  const at = { address: USDG, abi: usdgAbi } as const;
  const [spent, final, [used]] = await Promise.all([
    chain.test.readContract({ ...at, functionName: "authorizationState", args: [from, nonce] }),
    chain.test.getBlock({ blockTag: "finalized" }),
    chain.test.getContractEvents({ ...at, eventName: "AuthorizationUsed", args: { authorizer: from, nonce }, fromBlock: 0n }),
  ]);
  return { charged: Boolean(used), final: Boolean(used && used.blockNumber <= final.number), never: !spent && final.timestamp >= BigInt(validBefore), transaction: used?.transactionHash ?? null };
}

/** Everything in an error that contradicts the chain, or that a payer could not rely on. `body` is as sent. */
export async function lies(chain: Chain, status: number, body: any, p: Payment): Promise<string[]> {
  if (status === 200) return [];
  const fact = await truth(chain, p);
  const text: string = typeof body.error === "string" ? body.error : body.error.message;
  const wrong: string[] = [];
  const claim = (isWrong: boolean, what: string) => void (isWrong && wrong.push(`${what}: ${status} ${text}`));
  claim(!fact.never && /(not|never) (be )?charged(?! (again|twice))|nothing was charged|not taken/i.test(text), fact.charged ? "says it was not charged, after a charge" : "promises that there is no charge, although one can follow");
  claim(!fact.charged && /was charged|was paid for|charged once/i.test(text), "says that it was charged");
  // A second payment is right only if the first can never be taken, or if nobody but its payer has ever had it.
  claim(status === 402 && fact.charged, "asks for a second payment after a charge");
  const said = body.payment?.status;
  claim(said === undefined, "does not say what became of the payment");
  claim(said === "never_charged_final" && !fact.never, "is wrong to rule out a charge");
  claim(said === "not_submitted" && fact.charged, "says that it was not submitted, after a charge");
  claim(said === "charged_final" && !fact.final, "calls a charge final that is not");
  claim(said === "charged_not_final" && !fact.charged, "makes up a charge");
  claim(said?.startsWith("charged") && body.payment.transactionHash !== fact.transaction, "names another transaction");
  claim(["may_be_charged", "charged_not_final"].includes(said) && !/do not sign another|cannot be charged again/i.test(text), "does not warn against a second payment");
  return wrong;
}
