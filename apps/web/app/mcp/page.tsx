import type { Metadata } from "next";
import { Code } from "@/components/code";
import { Integration } from "@/components/integration";
import { ToolList } from "@/components/tool-list";

export const metadata: Metadata = { title: "MCP" };

const PAYMENT = `const call = { name: "canon_stock_quote", arguments: { symbol: "AAPL" } };
let result = await mcp.callTool(call);

if (result.isError && result.structuredContent?.x402Version) {
  // structuredContent holds the same terms as a REST 402 response.
  // createCanonPayment is in @canon/core/pay. limits: the chain, the token, the vault and the most you will pay.
  const { payload, retrievalNonce } = await createCanonPayment(result.structuredContent, account, limits);
  // Save call, payload and retrievalNonce here, and repeat exactly this call if there is no answer or an error.
  // An error says in payment.status what became of the payment. Do not sign another unless it is never_charged_final.
  result = await mcp.callTool({ ...call, _meta: { "x402/payment": payload, "canon/retrieval-nonce": retrievalNonce } });
}
// Then check it with verifyPaidResponse, as in the example above.
const envelope = result.structuredContent;`;

export default function Page() {
  return (
    <div className="wrap page">
      <div className="head"><div><h1>MCP server</h1><p>Seven tools over Streamable HTTP. They run the same code as the REST API and return the same signed envelopes.</p></div></div>
      <Integration />
      <section className="section" style={{ paddingBottom: 0 }}><div className="head"><h2>Tools</h2></div><ToolList /></section>
      <section className="section stack" style={{ paddingBottom: 0 }}>
        <h2>Paying from an MCP client</h2>
        <p>A tool that needs payment returns its terms as an error result. Sign them and call the tool again.</p>
        <Code text={PAYMENT} label="MCP payment example" />
      </section>
    </div>
  );
}
