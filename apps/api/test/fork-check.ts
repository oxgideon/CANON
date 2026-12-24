/**
 * Pays for a call with the real USDG contract, on a private local copy of Robinhood Chain, then checkpoints the
 * receipt. Reads mainnet but sends nothing to it: every transaction stays in the local copy.
 */
import { DEFAULT_EQUITIES, createChain, randomNonce, readDex, useEnvironmentProxy, verifyCanonicalEnvelope, verifyEnvelopePayment } from "@canon/core";
import { x402Client } from "@x402/core/client";
import { decodePaymentRequiredHeader, encodePaymentSignatureHeader } from "@x402/core/http";
import { ExactEvmScheme } from "@x402/evm/exact/client";
import { type Address, createWalletClient, erc20Abi, http } from "viem";
import { loadConfig } from "../src/config.js";
import { USDG, accounts, key, startApi, startChain } from "./harness.js";

const { env, chain: settings } = loadConfig({ ...process.env, X402_ENFORCE: "false" });
if (env.OUTBOUND_USE_ENV_PROXY) useEnvironmentProxy();
const ensure = (condition: unknown, message: string) => {
  if (!condition) throw new Error(message);
};

// Borrow test funds, in the copy only, from whichever Uniswap pool holds the most USDG against AAPL.
const { data } = await readDex(createChain(settings), { token: DEFAULT_EQUITIES.AAPL!.token, venue: "uniswap-v3" });
const pools = data.pools as { pool: Address; reserves: { pair: { units: string } } }[];
const holder = pools.sort((a, b) => Number(b.reserves.pair.units) - Number(a.reserves.pair.units))[0]?.pool;
if (!holder) throw new Error("Found no pool to borrow test USDG from");

const chain = await startChain(settings.rpcUrl);
let api: Awaited<ReturnType<typeof startApi>> | undefined;
try {
  await chain.test.impersonateAccount({ address: holder });
  await chain.test.setBalance({ address: holder, value: 10n ** 18n });
  const wallet = createWalletClient({ account: holder, chain: chain.test.chain, transport: http(chain.rpcUrl) });
  await chain.test.waitForTransactionReceipt({ hash: await wallet.writeContract({ address: USDG, abi: erc20Abi, functionName: "transfer", args: [accounts.payer.address, 1_000_000n] }) });

  api = await startApi({
    RPC_URL: chain.rpcUrl, X402_ENFORCE: "true", X402_PAY_TO: chain.vault, X402_FACILITATOR_PRIVATE_KEY: key(4),
    REGISTRY_ADDRESS: chain.registry,
  });
  const url = `${api.url}/v1/quote?symbol=AAPL`;
  const unpaid = await fetch(url);
  ensure(unpaid.status === 402, `expected 402, got ${unpaid.status}: ${await unpaid.clone().text()}`);
  const required = decodePaymentRequiredHeader(unpaid.headers.get("payment-required") ?? "");
  const payment = await new x402Client().register("eip155:4663", new ExactEvmScheme(accounts.payer)).createPaymentPayload(required);
  const headers = { "payment-signature": encodePaymentSignatureHeader(payment), "x-canon-retrieval-nonce": randomNonce() };

  const paid = await fetch(url, { headers });
  const text = await paid.text();
  ensure(paid.status === 200, `paid call failed: ${text}`);
  const body = JSON.parse(text);
  ensure((await verifyCanonicalEnvelope(body, accounts.oracle.address)).valid, "the paid response does not verify");
  const vaultBalance = () => chain.test.readContract({ address: USDG, abi: erc20Abi, functionName: "balanceOf", args: [chain.vault] });
  const received = await vaultBalance();
  ensure(received === BigInt(required.accepts[0]!.amount), `the fee vault received ${received}`);
  console.log(`ok    Paid call: the real USDG contract moved ${received} units to the fee vault and the response verifies`);

  const proof = await verifyEnvelopePayment(body, chain.test as never, { asset: USDG, payTo: chain.vault as Address, payer: accounts.payer.address, amount: received });
  ensure(proof.status === "confirmed", `the payment named in the envelope does not check out: ${JSON.stringify(proof.status)}`);
  console.log("ok    Attribution: the real contract's events tie the signed transaction hash and authorization nonce to that transfer");

  const { feeVault, usdgFees } = (await (await fetch(`${api.url}/v1/stats`)).json()) as { feeVault: { status: string; collected: { units: string }; unrouted: { units: string } }; usdgFees: { units: string } };
  ensure(feeVault.status === "ok" && feeVault.collected.units === usdgFees.units && feeVault.unrouted.units === usdgFees.units, `fee accounting does not match: ${JSON.stringify({ feeVault, usdgFees })}`);
  console.log(`ok    Fee accounting: the vault's totalFeesCollected and our ledger both say ${usdgFees.units} units, not yet routed`);

  const retry = await fetch(url, { headers });
  ensure(retry.status === 200 && (await retry.text()) === text, "a retry did not return the same response");
  const stranger = await fetch(url, { headers: { ...headers, "x-canon-retrieval-nonce": randomNonce() } });
  const other = await fetch(url.replace("AAPL", "NVDA"), { headers });
  ensure(stranger.status === 403 && other.status === 403, `expected 403 for a wrong nonce and another request, got ${stranger.status} and ${other.status}`);
  ensure((await vaultBalance()) === received, "a retry was charged");
  console.log("ok    Retry: the same bytes and no second charge. A wrong retrieval nonce or another request gets HTTP 403");

  await new Promise((r) => setTimeout(r, 5100)); // receipts must be five seconds old
  await chain.test.mine({ blocks: 1 }); // an idle copy has no new blocks, so its clock stands still
  const checkpoint = await api.service.checkpoints.commit();
  ensure(checkpoint?.leafCount === 1, "the receipt was not checkpointed");
  const { receipts } = (await (await fetch(`${api.url}/v1/receipts`)).json()) as { receipts: { id: string }[] };
  const { checkpointProof } = (await (await fetch(`${api.url}/v1/receipts/${receipts[0]!.id}`)).json()) as { checkpointProof: { status: string } };
  ensure(checkpointProof.status === "proven", `verifyReceipt says ${checkpointProof.status}`);
  console.log(`ok    Checkpoint, sent by the oracle signer and proven with verifyReceipt: root ${checkpoint?.root} committed`);
} catch (error) {
  console.log(`FAIL  ${(error as Error).message}`);
  process.exitCode = 1;
} finally {
  await api?.close();
  chain.stop();
}
