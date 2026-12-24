"use client";
import { API_URL } from "@/lib/api";
import { Code } from "./code";

export const mcpConfig = JSON.stringify({ mcpServers: { canon: { type: "http", url: `${API_URL}/mcp` } } }, null, 2);
export const cliConfig = `claude mcp add --transport http canon ${API_URL}/mcp`;
export const x402Example = `import { randomBytes } from "node:crypto";
import { x402Client } from "@x402/core/client";
import { encodePaymentSignatureHeader } from "@x402/core/http";
import { ExactEvmScheme } from "@x402/evm/exact/client";
import { verifyCanonicalEnvelope } from "@canon/core/verify";
import { privateKeyToAccount } from "viem/accounts";

const account = privateKeyToAccount(process.env.AGENT_PRIVATE_KEY);
const client = new x402Client().register("eip155:4663", new ExactEvmScheme(account));
const url = "${API_URL}/v1/quote?symbol=AAPL";

const terms = await (await fetch(url)).json(); // the 402 response: check the price before you sign
const payment = await client.createPaymentPayload(terms);
const headers = {
  "PAYMENT-SIGNATURE": encodePaymentSignatureHeader(payment),
  "X-Canon-Retrieval-Nonce": "0x" + randomBytes(32).toString("hex"), // your secret
};
// Save url and headers here. Repeating them returns the same response and is never charged twice.
let response;
for (let tries = 0; tries < 20; tries++) {
  response = await fetch(url, { headers }).catch(() => null);
  if (response && response.status !== 409 && response.status !== 502) break;
  await new Promise((resolve) => setTimeout(resolve, 2000));
}
if (!response) throw new Error("no answer yet: repeat the saved request later");
if (!response.ok) throw new Error(await response.text());
const envelope = await response.json();

// Take the signer from your own configuration, not from the response.
const check = await verifyCanonicalEnvelope(envelope, process.env.CANON_SIGNER);
if (!check.valid || check.expired) throw new Error(check.reason ?? "expired");
console.log(envelope.data.price.decimal);`;

export function Integration() {
  return (
    <div className="pair">
      <div className="stack">
        <h3>MCP client configuration</h3>
        <p>Works with any client that supports Streamable HTTP.</p>
        <Code text={mcpConfig} label="MCP configuration" />
        <p>Or add it to Claude Code:</p>
        <Code text={cliConfig} label="Claude Code command" />
      </div>
      <div className="stack">
        <h3>Pay per call with x402</h3>
        <p>Sign one USDG authorization, then repeat the same request until it is answered. Clients that sign a new payment on each retry can pay twice.</p>
        <Code text={x402Example} label="x402 example" />
      </div>
    </div>
  );
}
