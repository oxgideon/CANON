/** Agent 1, over MCP: compares a Stock Token's oracle price with its DEX price and flags a gap. */
import { type Amount, type EndpointPath, amountFromDecimal } from "@canon/core";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StreamableHTTPClientTransport } from "@modelcontextprotocol/sdk/client/streamableHttp.js";
import type { PaymentRequired } from "@x402/core/types";
import { API_URL, type Payment, accept, collect, log, main, pay, trustedSigner } from "./shared.js";

const symbol = (process.env.SENTINEL_SYMBOL || "AAPL").toUpperCase();
const thresholdBps = BigInt(process.env.SENTINEL_THRESHOLD_BPS || "100");

await main(`Market sentinel (MCP): ${symbol}`, async () => {
  const signer = await trustedSigner();
  const mcp = new Client({ name: "canon-market-sentinel", version: "0.1.0" });
  await mcp.connect(new StreamableHTTPClientTransport(new URL(`${API_URL}/mcp`)));
  try {
    const call = async (name: string, endpoint: EndpointPath, args: Record<string, string>) => {
      const request = { name, arguments: args };
      let result = await mcp.callTool(request);
      let payment: Payment | null = null;
      if (result.isError && (result.structuredContent as { x402Version?: number } | undefined)?.x402Version) {
        payment = await pay(result.structuredContent as unknown as PaymentRequired);
        const _meta = { "x402/payment": payment.payload, "canon/retrieval-nonce": payment.retrievalNonce };
        result = await collect(async () => {
          const answer = await mcp.callTool({ ...request, _meta }).catch(() => null);
          const text = answer?.isError ? ((answer.content as { text?: string }[])[0]?.text ?? "") : "";
          return /^(PAYMENT_ERROR|PAYMENT_IN_PROGRESS)/.test(text) ? null : answer;
        });
      }
      if (result.isError) throw new Error((result.content as { text?: string }[])[0]?.text ?? "The tool failed");
      return accept(result.structuredContent, signer, { endpoint, request: args, payment });
    };

    const quote = await call("canon_stock_quote", "/v1/quote", { symbol, source: "chainlink" });
    const { price, basis, token } = quote.data as { price: Amount; basis: string; token: string };
    log("oracle", `${price.decimal} USD ${basis.replace("_", " ")}`);
    if (basis !== "per_token") throw new Error("Only a per-token price can be compared with a DEX");

    const dex = await call("canon_dex_liquidity", "/v1/dex/liquidity", { token });
    const reference = dex.data.reference as { venue: string; pool: string; price: Amount } | null;
    if (!reference) return log("decision", "HOLD: the DEX pools give no price that others confirm");
    log("dex", `${reference.price.decimal} USDG on ${reference.venue}`);

    // Integer arithmetic at a common scale, so the decision does not depend on floating point.
    const [oracle, market] = [price, reference.price].map((p) => BigInt(amountFromDecimal(p.decimal, 18).units)) as [bigint, bigint];
    const gapBps = ((market - oracle) * 10_000n) / oracle;
    if (quote.isStale || dex.isStale) return log("decision", `HOLD: data is not fresh (gap ${gapBps} bps)`);
    const large = (gapBps < 0n ? -gapBps : gapBps) >= thresholdBps;
    log("decision", large ? `ALERT: DEX trades ${gapBps} bps from the oracle (threshold ${thresholdBps})` : `OK: gap of ${gapBps} bps is within ${thresholdBps}`);
  } finally {
    await mcp.close();
  }
});
