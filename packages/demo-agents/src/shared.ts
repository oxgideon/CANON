import { type CanonicalEnvelope, ROBINHOOD_CHAIN_ID, ROBINHOOD_DEFAULTS, ReplayGuard, amountFromDecimal, amountFromUnits, useEnvironmentProxy, verifyCanonicalEnvelope } from "@canon/core";
import { x402Client } from "@x402/core/client";
import type { PaymentPayload, PaymentRequired } from "@x402/core/types";
import { ExactEvmScheme } from "@x402/evm/exact/client";
import { type Hex, isAddressEqual } from "viem";
import { privateKeyToAccount } from "viem/accounts";

const env = (name: string) => process.env[name] || undefined;
if (env("OUTBOUND_USE_ENV_PROXY") === "true") useEnvironmentProxy();
export const API_URL = (env("CANON_API_URL") ?? "http://localhost:4000").replace(/\/$/, "");
const NETWORK = `eip155:${ROBINHOOD_CHAIN_ID}` as const;
const account = env("AGENT_PRIVATE_KEY") ? privateKeyToAccount(env("AGENT_PRIVATE_KEY") as Hex) : null;
const maxPerCall = BigInt(amountFromDecimal(env("AGENT_MAX_USDG_PER_CALL") ?? "0.05", 6).units);
const guard = new ReplayGuard();

export const log = (step: string, detail: string) => console.log(`  ${step.padEnd(12)} ${detail}`);

/** The signer to trust. Without CANON_SIGNER this falls back to asking the API, which cannot detect an impostor. */
export async function trustedSigner(): Promise<string> {
  const pinned = env("CANON_SIGNER");
  if (pinned) return pinned;
  const response = await fetch(`${API_URL}/v1/oracle/info`);
  if (!response.ok) throw new Error(`Could not read oracle info: HTTP ${response.status}`);
  const { signer } = (await response.json()) as { signer: { address: string } };
  log("warning", `CANON_SIGNER is not set, so trusting the signer the API reports: ${signer.address}`);
  return signer.address;
}

/** Signs a payment only if it is USDG on the expected chain and within the agent's own limit. */
export async function pay(required: PaymentRequired): Promise<PaymentPayload> {
  if (!account) throw new Error("This API requires payment. Set AGENT_PRIVATE_KEY to a wallet that holds USDG.");
  const terms = required.accepts.find((t) => t.network === NETWORK && t.scheme === "exact" && isAddressEqual(t.asset as Hex, ROBINHOOD_DEFAULTS.usdg));
  if (!terms) throw new Error("The API did not offer USDG on Robinhood Chain");
  const price = amountFromUnits(BigInt(terms.amount), 6).decimal;
  if (BigInt(terms.amount) > maxPerCall) throw new Error(`Price ${price} USDG is over this agent's limit per call`);
  log("payment", `authorizing ${price} USDG from ${account.address}`);
  return new x402Client().register(NETWORK, new ExactEvmScheme(account)).createPaymentPayload({ ...required, accepts: [terms] });
}

/** Checks everything an agent needs to know before it acts on a response. */
export async function accept(value: unknown, signer: string, expected: { kind: string; request: Record<string, unknown> }): Promise<CanonicalEnvelope> {
  const check = await verifyCanonicalEnvelope(value, signer, { expectedChainId: ROBINHOOD_CHAIN_ID });
  if (!check.valid) throw new Error(`Rejected response: ${check.reason}`);
  const envelope = value as CanonicalEnvelope;
  if (envelope.kind !== expected.kind) throw new Error(`Rejected response: expected ${expected.kind}, got ${envelope.kind}`);
  for (const [name, wanted] of Object.entries(expected.request))
    if (envelope.request[name] !== wanted) throw new Error(`Rejected response: it answers a different ${name}`);
  if (!guard.accept(envelope)) throw new Error("Rejected response: expired or already used");
  log("verified", `${envelope.kind} signed by ${check.recoveredSigner}, data is ${envelope.freshness.status}`);
  return envelope;
}

export async function main(name: string, run: () => Promise<void>): Promise<void> {
  console.log(`\n${name}`);
  try {
    await run();
  } catch (error) {
    console.error(`  failed       ${(error as Error).message}`);
    process.exitCode = 1;
  }
}
