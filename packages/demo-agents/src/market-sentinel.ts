/** Agent 1, over MCP: compares a Stock Token's oracle price with its DEX price and flags a gap. */
import { type Amount, amountFromDecimal } from "@canon/core";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StreamableHTTPClientTransport } from "@modelcontextprotocol/sdk/client/streamableHttp.js";
import type { PaymentRequired } from "@x402/core/types";
import { API_URL, accept, log, main, pay, trustedSigner } from "./shared.js";

const symbol = (process.env.SENTINEL_SYMBOL || "AAPL").toUpperCase();
const thresholdBps = BigInt(process.env.SENTINEL_THRESHOLD_BPS || "100");

await main(`Market sentinel (MCP): ${symbol}`, async () => {
  const signer = await trustedSigner();
  const mcp = new Client({ name: "canon-market-sentinel", version: "0.1.0" });
  await mcp.connect(new StreamableHTTPClientTransport(new URL(`${API_URL}/mcp`)));
  try {
    const call = async (name: string, kind: string, args: Record<string, string>) => {
      const request = { name, arguments: args };
      let result = await mcp.callTool(request);
      if (result.isError && (result.structuredContent as { x402Version?: number } | undefined)?.x402Version)
        result = await mcp.callTool({ ...request, _meta: { "x402/payment": await pay(result.structuredContent as unknown as PaymentRequired) } });
      if (result.isError) throw new Error((result.content as { text?: string }[])[0]?.text ?? "The tool failed");
      return accept(result.structuredContent, signer, { kind, request: args });
    };

    const quote = await call("canon_stock_quote", "stock.quote", { symbol, source: "chainlink" });
    const { price, basis, token } = quote.data as { price: Amount; basis: string; token: string };
    log("oracle", `${price.decimal} USD ${basis.replace("_", " ")}`);
    if (basis !== "per_token") throw new Error("Only a per-token price can be compared with a DEX");

    const dex = await call("canon_dex_liquidity", "dex.liquidity", { token });
    const reference = dex.data.reference as { venue: string; pool: string; price: Amount } | null;
    if (!reference) return log("decision", "HOLD: no DEX pool with a usable price");
    log("dex", `${reference.price.decimal} USDG on ${reference.venue}`);

    // Integer arithmetic at a common scale, so the decision does not depend on floating point.
    const [oracle, market] = [price, reference.price].map((p) => BigInt(amountFromDecimal(p.decimal, 18).units)) as [bigint, bigint];
    const gapBps = ((market - oracle) * 10_000n) / oracle;
    if (quote.freshness.status !== "fresh" || dex.freshness.status !== "fresh") return log("decision", `HOLD: data is not fresh (gap ${gapBps} bps)`);
    const large = (gapBps < 0n ? -gapBps : gapBps) >= thresholdBps;
    log("decision", large ? `ALERT: DEX trades ${gapBps} bps from the oracle (threshold ${thresholdBps})` : `OK: gap of ${gapBps} bps is within ${thresholdBps}`);
  } finally {
    await mcp.close();
  }
});
