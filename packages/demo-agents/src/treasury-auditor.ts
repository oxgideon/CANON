/** Agent 2, over REST: reads a treasury's balances, then checks CANON's newest paid receipt against the chain. */
import { type Amount, type EndpointPath, ROBINHOOD_DEFAULTS } from "@canon/core";
import { encodePaymentSignatureHeader } from "@x402/core/http";
import type { PaymentRequired } from "@x402/core/types";
import { getAddress, isAddressEqual } from "viem";
import { API_URL, type Payment, accept, collect, log, main, pay, trustedSigner } from "./shared.js";

const treasury = getAddress(process.env.TREASURY_ADDRESS || ROBINHOOD_DEFAULTS.usdg);

await main(`Treasury auditor (REST): ${treasury}`, async () => {
  const signer = await trustedSigner();
  const call = async (path: EndpointPath, params: Record<string, string>) => {
    const url = `${API_URL}${path}?${new URLSearchParams(params)}`;
    let response = await fetch(url);
    let payment: Payment | null = null;
    if (response.status === 402) {
      payment = await pay((await response.json()) as PaymentRequired);
      const headers = { "PAYMENT-SIGNATURE": encodePaymentSignatureHeader(payment.payload), "X-Canon-Retrieval-Nonce": payment.retrievalNonce };
      response = await collect(async () => {
        const answer = await fetch(url, { headers }).catch(() => null);
        return answer && ![409, 502].includes(answer.status) ? answer : null;
      });
    }
    if (!response.ok) throw new Error(`${path} returned HTTP ${response.status}: ${await response.text()}`);
    return accept(await response.json(), signer, { endpoint: path, request: params, payment });
  };

  const wallet = await call("/v1/wallet/state", { address: treasury });
  const { native, tokens, blockNumber } = wallet.data as { native: { balance: Amount }; tokens: { symbol: string; balance: Amount | null }[]; blockNumber: string };
  log("balances", [`${native.balance.decimal} ETH`, ...tokens.map((t) => `${t.balance?.decimal} ${t.symbol}`)].join(", ") + ` at block ${blockNumber}`);

  type Paid = { amount: Amount; payer: string; payTo: string; transactionHash: string };
  const list = await fetch(`${API_URL}/v1/receipts?paid=true&limit=1`);
  if (!list.ok) throw new Error(`Receipts returned HTTP ${list.status}`);
  const payment = ((await list.json()) as { receipts: { payment: Paid }[] }).receipts[0]?.payment;
  if (!payment) return log("audit", "No paid receipts exist yet, so there is no settlement to audit");

  // Receipts are the API's own claim. The decoded transaction is separate evidence, taken from the chain.
  const tx = await call("/v1/tx/decode", { hash: payment.transactionHash });
  const { status, transfers } = tx.data as { status: string; transfers: { token: string; from: string; to: string; rawValue: string }[] };
  const match = transfers.some((t) =>
    isAddressEqual(t.token as `0x${string}`, ROBINHOOD_DEFAULTS.usdg) && t.from === payment.payer && t.to === payment.payTo && t.rawValue === payment.amount.units);
  if (status !== "success" || !match) throw new Error(`Receipt does not match transaction ${payment.transactionHash}`);
  log("audit", `OK: ${payment.amount.decimal} USDG moved from ${payment.payer} to ${payment.payTo}`);
});
