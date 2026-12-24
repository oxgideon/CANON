import type { Metadata } from "next";
import { Code } from "@/components/code";
import { Integration } from "@/components/integration";
import { ToolList } from "@/components/tool-list";

export const metadata: Metadata = { title: "MCP" };

const PAYMENT = `const call = { name: "canon_stock_quote", arguments: { symbol: "AAPL" } };
let result = await mcp.callTool(call);

if (result.isError && result.structuredContent?.x402Version) {
  // structuredContent holds the same terms as a REST 402 response.
  const payment = await x402.createPaymentPayload(result.structuredContent);
  result = await mcp.callTool({ ...call, _meta: { "x402/payment": payment } });
}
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
