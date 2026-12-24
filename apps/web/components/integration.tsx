"use client";
import { API_URL } from "@/lib/api";
import { Code } from "./code";

export const mcpConfig = JSON.stringify({ mcpServers: { canon: { type: "http", url: `${API_URL}/mcp` } } }, null, 2);
export const cliConfig = `claude mcp add --transport http canon ${API_URL}/mcp`;
export const x402Example = `import { x402Client, wrapFetchWithPayment } from "@x402/fetch";
import { ExactEvmScheme } from "@x402/evm/exact/client";
import { verifyCanonicalEnvelope } from "@canon/core/verify";
import { privateKeyToAccount } from "viem/accounts";

const account = privateKeyToAccount(process.env.AGENT_PRIVATE_KEY);
const client = new x402Client().register("eip155:4663", new ExactEvmScheme(account));
const paidFetch = wrapFetchWithPayment(fetch, client);

const response = await paidFetch("${API_URL}/v1/quote?symbol=AAPL");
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
        <p>The client signs a USDG authorization when the API answers 402, then retries.</p>
        <Code text={x402Example} label="x402 example" />
      </div>
    </div>
  );
}
