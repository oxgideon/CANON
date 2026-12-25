"use client";
import { API_URL } from "@/lib/api";
import { NETWORK } from "@/lib/network";
import { Code } from "./code";

export const mcpConfig = JSON.stringify({ mcpServers: { canon: { type: "http", url: `${API_URL}/mcp` } } }, null, 2);
export const cliConfig = `claude mcp add --transport http canon ${API_URL}/mcp`;
export const x402Example = `import { createCanonPayment } from "@canon/core/pay";
import { followLists, verifyPaidResponse } from "@canon/core/register";
import { createPublicClient, http } from "viem";
import { privateKeyToAccount } from "viem/accounts";

const account = privateKeyToAccount(process.env.AGENT_PRIVATE_KEY);
const url = "${API_URL}/v1/quote?symbol=AAPL";

const terms = await (await fetch(url)).json(); // the 402 response
const usdg = "0x5fc5360D0400a0Fd4f2af552ADD042D716F1d168";
const vault = process.env.CANON_VAULT; // Who you pay. From your own configuration, not from the terms.
// Signs only for this token, chain and vault, and at most 0.01 USDG. The headers hold your secret retrieval nonce.
const { headers } = await createCanonPayment(terms, account, { chainId: ${NETWORK.chainId}, asset: usdg, maxAmount: 10_000n, payTo: vault });
// Save url and headers here. Repeating them returns the same response and is never charged twice.
let response;
for (let tries = 0; tries < 20; tries++) {
  response = await fetch(url, { headers }).catch(() => null);
  if (response && response.status !== 409 && response.status !== 429 && response.status < 500) break;
  await new Promise((resolve) => setTimeout(resolve, 2000));
}
if (!response) throw new Error("no answer yet: repeat the saved request later");
// The error says in payment.status what became of the payment. Sign another only if it is never_charged_final.
if (!response.ok) throw new Error(await response.text());
const envelope = await response.json();

// Whose signatures count follows from the list of operators in your own configuration. That the payment was made is
// looked up at your own provider of the chain. Without one, the status is "payment not verified": do not rely on it.
const [version, hash] = process.env.CANON_OPERATOR_LIST.split(":");
const { lists } = await (await fetch("${API_URL}/v1/operators")).json();
const rules = await followLists({ version: Number(version), hash }, lists);
const client = createPublicClient({ transport: http(process.env.RPC_URL) });
const check = await verifyPaidResponse(envelope, { rules, client, payer: account.address, endpoint: "/v1/quote" });
if (check.status !== "valid" || check.expired) throw new Error(check.reason ?? "expired");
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
        <p>Sign one USDG authorization, then repeat the same request until it is answered. Clients that sign a new payment on each retry can pay twice. An ordinary x402 client does not work here, because the payment nonce has to name this deployment.</p>
        <Code text={x402Example} label="x402 example" />
      </div>
    </div>
  );
}
