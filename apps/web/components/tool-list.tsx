"use client";
import { API_URL, useApi } from "@/lib/api";

type Spec = { paths: Record<string, Record<string, { operationId?: string; description?: string; "x-price-usdg"?: string }>> };

export function ToolList() {
  const { data, error } = useApi<Spec>("/openapi.json");
  if (error) return <p className="notice bad">{error.message}</p>;
  if (!data) return <p className="muted">Loading tools from {API_URL}…</p>;
  const tools = Object.values(data.paths).flatMap((methods) => Object.values(methods)).filter((op) => op.operationId);
  tools.push({ operationId: "canon_oracle_info", description: "Signer address, signing scheme, prices, payment terms, access tiers and configured data sources." });
  return (
    <div className="card scroll"><table><thead><tr><th>Tool</th><th>What it does</th><th className="num">Price</th></tr></thead><tbody>
      {tools.map((t) => <tr key={t.operationId}><td className="mono">{t.operationId}</td><td className="wraps">{t.description?.replaceAll("`", "")}</td><td className="num">{t["x-price-usdg"] ? `${t["x-price-usdg"]} USDG` : "Free"}</td></tr>)}
    </tbody></table></div>
  );
}
