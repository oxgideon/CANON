/**
 * Pays for a call with the real USDG contract, on a private local copy of Robinhood Chain, then checkpoints the
 * receipt. Reads mainnet but sends nothing to it: every transaction stays in the local copy.
 */
import { DEFAULT_EQUITIES, type OperatorList, REVIEWED_USDG_CODE, claimOf, createChain, judge, randomNonce, readDex, useEnvironmentProxy, verifyCanonicalEnvelope, verifyCorrection, verifyEnvelopePayment } from "@canon/core";
import { decodePaymentRequiredHeader, encodePaymentSignatureHeader } from "@x402/core/http";
import { type Address, type Hex, concat, createWalletClient, erc20Abi, http, toEventSelector } from "viem";
import { generatePrivateKey, privateKeyToAccount } from "viem/accounts";
import { loadConfig } from "../src/config.js";
import { Refunds } from "../src/refunds.js";
import { USDG, accounts, key, signPayment, startApi, startChain } from "./harness.js";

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
    RPC_URL: chain.rpcUrl, HTTP_TIMEOUT_MS: "30000", X402_ENFORCE: "true", X402_PAY_TO: chain.vault, X402_FACILITATOR_PRIVATE_KEY: key(4),
    REGISTRY_ADDRESS: chain.registry,
  });
  const url = `${api.url}/v1/quote?symbol=AAPL`;
  const unpaid = await fetch(url);
  ensure(unpaid.status === 402, `expected 402, got ${unpaid.status}: ${await unpaid.clone().text()}`);
  const required = decodePaymentRequiredHeader(unpaid.headers.get("payment-required") ?? "");
  // A copy fetches what it needs from the public node, once, and that can take longer than a payment is waited for. So
  // everything that a transfer needs is fetched first, with a transfer that is then undone.
  const before = await chain.test.snapshot();
  const { authorization, signature } = (await signPayment(required)).payload.payload;
  await chain.send("MockUSDG", "MockUSDG", USDG, "transferWithAuthorization", [authorization.from, authorization.to, BigInt(authorization.value), BigInt(authorization.validAfter), BigInt(authorization.validBefore), authorization.nonce, signature]);
  await chain.test.revert({ id: before });
  const { payload: payment, retrievalNonce } = await signPayment(required);
  const headers = { "payment-signature": encodePaymentSignatureHeader(payment), "x-canon-retrieval-nonce": retrievalNonce as string };

  const paid = await fetch(url, { headers });
  const text = await paid.text();
  ensure(paid.status === 200, `paid call failed: ${text}`);
  const body = JSON.parse(text);
  ensure((await verifyCanonicalEnvelope(body, accounts.oracle.address)).valid, "the paid response does not verify");
  const vaultBalance = () => chain.test.readContract({ address: USDG, abi: erc20Abi, functionName: "balanceOf", args: [chain.vault] });
  const received = await vaultBalance();
  ensure(received === BigInt(required.accepts[0]!.amount), `the fee vault received ${received}`);
  const { gasUsed } = await chain.test.getTransactionReceipt({ hash: body.attestation.paymentTransactionHash });
  console.log(`ok    Paid call: the real USDG contract moved ${received} units to the fee vault for ${gasUsed} gas, and the response verifies`);

  const proof = await verifyEnvelopePayment(body, chain.test as never, { asset: USDG, payTo: chain.vault as Address, payer: accounts.payer.address, amount: received });
  ensure(proof.status === "confirmed", `the payment named in the envelope does not check out: ${JSON.stringify(proof.status)}`);
  console.log("ok    Attribution: the real contract's events tie the signed transaction hash and authorization nonce to that transfer");

  await chain.test.mine({ blocks: 3 });
  const claimed = (await api.store.findPayment({ authorizationKey: `eip155:4663:${USDG}:${accounts.payer.address}:${payment.payload.authorization.nonce}`.toLowerCase() }))!;
  // The same node twice: this checks the real contract's events, and not that two providers agree.
  const both = [0, 1].map(() => createChain({ ...settings, rpcUrl: chain.rpcUrl }));
  const looked = (amountUnits: string) => judge(both, claimOf(claimed.authorizationKey, [claimed.payer, claimed.asset, claimed.payTo, amountUnits].join().toLowerCase(), claimed.validBefore)!, { code: REVIEWED_USDG_CODE });
  const seen = await looked(claimed.amountUnits);
  ensure(seen.is === "paid" && seen.final && !seen.late && seen.place.transactionHash === body.attestation.paymentTransactionHash && seen.place.logIndex === claimed.transferLogIndex, `the payment cannot be proven afterwards: ${JSON.stringify(seen)}`);
  const lied = await looked("1");
  ensure(lied.is === "other" && lied.units === claimed.amountUnits, `another amount was registered, and the chain is read as ${JSON.stringify(lied)}`);
  console.log("ok    Payment checker: the real contract has the code that was reviewed, its events prove the payment, and a false amount is noticed");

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

  // Attacks from docs/SECURITY.md, which need the real contract to mean anything.
  const pay = async (signature?: { from: Address }, payer = accounts.payer) => {
    const accepted = required.accepts[0]!;
    const { payload: made, retrievalNonce } = await signPayment(required, payer);
    const { authorization } = made.payload;
    // A contract wallet's own code judges the signature, so any bytes will do.
    const payload = signature ? { ...made, accepted, payload: { signature: `0x${"11".repeat(70)}`, authorization: { ...authorization, from: signature.from } } } : made;
    return { authorization: payload.payload.authorization, signature: payload.payload.signature, headers: { "payment-signature": encodePaymentSignatureHeader(payload), "x-canon-retrieval-nonce": retrievalNonce as string } };
  };
  const contractWallet = async (burn: bigint, onlyWhenReal: boolean) => {
    const from = await chain.deploy("Fixtures", "MockWallet", [burn, onlyWhenReal]);
    await chain.test.waitForTransactionReceipt({ hash: await wallet.writeContract({ address: USDG, abi: erc20Abi, functionName: "transfer", args: [from, 100_000n] }) });
    return pay({ from });
  };
  /** Gas used by every transaction of the facilitator's wallet since a block. */
  const facilitatorGas = async (after: bigint) => {
    let gas = 0n;
    for (let blockNumber = after + 1n; blockNumber <= (await chain.test.getBlockNumber({ cacheTime: 0 })); blockNumber++)
      for (const hash of (await chain.test.getBlock({ blockNumber })).transactions) {
        const receipt = await chain.test.getTransactionReceipt({ hash });
        if (receipt.from.toLowerCase() === accounts.facilitator.address.toLowerCase()) gas += receipt.gasUsed;
      }
    return gas;
  };
  const outcomes: string[] = [];
  for (const [name, burn, hides, status, limit] of [["honest", 0n, false, 200, 150_000n], ["burning", 28_000_000n, false, 502, 0n], ["burning under the cap", 120_000n, false, 200, 250_000n], ["burning only outside simulations", 28_000_000n, true, 502, 150_000n]] as const) {
    const payment = await contractWallet(burn, hides);
    const before = await chain.test.getBlockNumber({ cacheTime: 0 });
    const response = await fetch(url, { headers: payment.headers });
    const spent = await facilitatorGas(before);
    ensure(response.status === status, `a contract wallet that is ${name} got ${response.status}: ${await response.text()}`);
    ensure(spent <= limit, `a contract wallet that is ${name} made the facilitator use ${spent} gas`);
    outcomes.push(`${name} ${status}, ${spent} gas`);
  }
  console.log(`ok    Gas (H4): contract wallets on the real contract got: ${outcomes.join("; ")}`);

  const early = await pay();
  const read = api.service.chain.client.readContract;
  api.service.chain.client.readContract = ((call: { functionName: string }) => (call.functionName === "latestRoundData" ? Promise.reject(new Error("source down")) : read(call as never))) as never;
  const unserved = await fetch(url, { headers: early.headers });
  ensure(unserved.status >= 500, `expected a failed read, got ${unserved.status}`);
  api.service.chain.client.readContract = read;
  const { from, to, value, validAfter, validBefore, nonce } = early.authorization;
  await chain.send("MockUSDG", "MockUSDG", USDG, "transferWithAuthorization", [from, to, BigInt(value), BigInt(validAfter), BigInt(validBefore), nonce, early.signature]);
  const beforeRetry = await vaultBalance();
  const recovered = await fetch(url, { headers: early.headers });
  ensure(recovered.status === 200 && (await vaultBalance()) === beforeRetry, `a payment taken after a failed request was not honoured: ${recovered.status}`);
  console.log("ok    Late settlement (M5): a payment submitted by someone else after a failed request still got its response, with one charge");

  const recorded = async () => (await api!.store.db.select().from(api!.store.t.payments)).length;
  const known = await recorded();
  const empty = await pay(undefined, privateKeyToAccount(generatePrivateKey()));
  const unfunded = await fetch(url, { headers: empty.headers });
  ensure(unfunded.status === 402 && (await recorded()) === known, `a wallet without USDG got ${unfunded.status} and left ${(await recorded()) - known} rows`);
  console.log("ok    Unfunded payment (R2): refused by the real contract's balance, and nothing was stored");

  const restless = await pay();
  const snapshot = await chain.test.snapshot();
  const served = await fetch(url, { headers: restless.headers });
  ensure(served.status === 200, `paid call failed: ${served.status}`);
  const movedEnvelope = await served.json();
  const { attestation } = movedEnvelope as { attestation: { paymentTransactionHash: string } };
  const usual = await chain.test.getTransactionReceipt({ hash: attestation.paymentTransactionHash as `0x${string}` });
  console.log(`ok    Gas (R4): another payment from an ordinary wallet, to a vault that already holds USDG, took ${usual.gasUsed} gas`);
  await chain.test.revert({ id: snapshot }); // A reorganization, after which someone else submits the same payment.
  const a = restless.authorization;
  const { transactionHash: landed } = await chain.send("MockUSDG", "MockUSDG", USDG, "transferWithAuthorization", [a.from, a.to, BigInt(a.value), BigInt(a.validAfter), BigInt(a.validBefore), a.nonce, restless.signature]);

  await new Promise((r) => setTimeout(r, 5100)); // receipts must be five seconds old
  await chain.test.mine({ blocks: 3 }); // an idle copy has no new blocks, so its clock stands still and nothing is finalized
  await api.service.maintain();
  const checkpoint = await api.service.checkpoints.commit();
  ensure(checkpoint?.leafCount === 5, `expected all 5 paid receipts in the checkpoint, got ${checkpoint?.leafCount}`);
  const moved = (await (await fetch(`${api.url}/v1/receipts/${served.headers.get("x-canon-receipt")}`)).json()) as { payment: Record<string, unknown>; checkpointProof: { status: string } };
  ensure(
    moved.payment.status === "paid" && moved.payment.transactionHash === landed && moved.payment.signedTransactionHash === attestation.paymentTransactionHash && moved.checkpointProof.status === "proven" &&
      (await verifyCorrection(movedEnvelope, moved.payment.correction, accounts.oracle.address)).paymentTransactionHash === landed,
    `the receipt of a payment that moved says ${JSON.stringify(moved)}`,
  );
  console.log("ok    Reorganization (R3): a payment that moved after signing is reported with both transactions, and its corrected attestation is valid and in the checkpoint");
  const { receipts } = (await (await fetch(`${api.url}/v1/receipts`)).json()) as { receipts: { id: string }[] };
  receipts.splice(receipts.findIndex((r) => r.id === served.headers.get("x-canon-receipt")), 1);
  const { checkpointProof } = (await (await fetch(`${api.url}/v1/receipts/${receipts[0]!.id}`)).json()) as { checkpointProof: { status: string } };
  ensure(checkpointProof.status === "proven", `verifyReceipt says ${checkpointProof.status}`);
  console.log(`ok    Checkpoint, sent by the oracle signer and proven with verifyReceipt: root ${checkpoint?.root} committed`);

  // Refunds: the real contract, with a mock multisig and answers of the witness that are made up here.
  const lost = await pay();
  const save = api.store.saveCandidate;
  api.store.saveCandidate = () => Promise.reject(new Error("signer lost"));
  const charged = await fetch(url, { headers: lost.headers });
  api.store.saveCandidate = save;
  ensure(charged.status === 502, `expected a charge without a response, got ${charged.status}`);
  const settle = async () => {
    await chain.test.mine({ blocks: 3 });
    await api!.service.maintain();
  };
  await settle();
  const due = (await api.store.unsignedPayments()).find((p) => p.authorizationNonce.toLowerCase() === lost.authorization.nonce.toLowerCase())!;
  await api.store.giveUp(due.id, "closed by the check");
  await settle();
  const owners = [accounts.deployer, accounts.oracle, accounts.stranger].sort((x, y) => (x.address.toLowerCase() < y.address.toLowerCase() ? -1 : 1));
  const multisig = await chain.deploy("Fixtures", "MockMultisig", [owners.map((o) => o.address), 2n]);
  await chain.test.waitForTransactionReceipt({ hash: await wallet.writeContract({ address: USDG, abi: erc20Abi, functionName: "transfer", args: [multisig, 100_000n] }) });
  const answers = { terms: [due.payer, due.asset, due.payTo, due.amountUnits].join(",").toLowerCase(), valid_before: String(due.validBefore), decision: "refund", deployment: (await api.service.payments.decider.identity()).id };
  const config = loadConfig({ NODE_ENV: "test", RPC_URL: chain.rpcUrl, X402_PAY_TO: due.payTo });
  const small = (address: string) => address.toLowerCase() as Hex;
  const current = { deployment: answers.deployment, chainId: config.chain.chainId, terms: { vaults: [small(due.payTo)], assets: [small(due.asset)], refundWallet: small(multisig) }, rpc: { providers: [], level: 0, until: 0, record: null } } as unknown as OperatorList;
  const agreed = { current, refund: () => ["a", "b"], refunds: [], vaults: [small(due.payTo)], wallets: [{ address: small(multisig), since: 0 }] };
  const refunds = new Refunds(config, createChain(config.chain), api.store, async () => [answers] as never, agreed);
  const { typed } = await refunds.prepare(due.id);
  const refundCall = await refunds.sign(due.id, concat(await Promise.all(owners.slice(0, 2).map((o) => o.signTypedData(typed)))));
  const submit = async (data: Hex) => chain.test.waitForTransactionReceipt({ hash: await createWalletClient({ account: accounts.stranger, transport: http(chain.rpcUrl) }).sendTransaction({ to: USDG, data, chain: null }) });
  const held = () => chain.test.readContract({ address: USDG, abi: erc20Abi, functionName: "balanceOf", args: [accounts.payer.address] });
  const poorer = await held();
  const first = await submit(refundCall);
  const second = await submit(refundCall);
  const early2 = (await refunds.check(due.id)).status;
  await chain.test.mine({ blocks: 3 });
  const { status: ended } = await refunds.check(due.id);
  await api.service.maintain(); // The API looks for itself.
  const refunded = await api.store.findPayment({ id: due.id });
  ensure(first.status === "success" && second.status === "success" && JSON.stringify(second.logs.map((l) => l.topics[0])) === JSON.stringify([toEventSelector("AuthorizationAlreadyUsed(address,bytes32)")]), `the real contract answered a repeated refund with ${second.status} and ${second.logs.length} events`);
  ensure((await held()) - poorer === BigInt(due.amountUnits) && early2 === "signed" && ended === "refunded" && refunded?.refundTransactionHash === first.transactionHash, `the refund ended as ${early2}, ${ended}, and the payment as ${refunded?.status} with ${refunded?.refundTransactionHash}`);
  console.log("ok    Refund: the real contract paid it once from a mock multisig. A second submission reported success, and moved nothing. It counted only once final");
} catch (error) {
  console.log(`FAIL  ${(error as Error).message}`);
  process.exitCode = 1;
} finally {
  await api?.close();
  chain.stop();
}
