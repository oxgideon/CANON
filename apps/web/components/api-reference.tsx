"use client";
import { API_URL, type Info, useApi } from "@/lib/api";
import { Code } from "./code";

type Schema = { type?: string; enum?: unknown[]; default?: unknown; description?: string };
type Parameter = { name: string; in: string; required: boolean; description?: string; schema: Schema };
type Operation = { summary: string; description?: string; parameters?: Parameter[]; requestBody?: { content: { "application/json": { schema: { properties?: Record<string, Schema>; required?: string[] } } } }; "x-price-usdg"?: string };
type Spec = { paths: Record<string, Record<string, Operation>> };

const EXAMPLES: Record<string, string> = {
  "/v1/normalize": `curl ${API_URL}/v1/normalize -H 'content-type: application/json' \\\n  -d '{"format":"csv","content":"Price\\n\\"$1,234.50\\"\\n"}'`,
  "/v1/quote": `curl '${API_URL}/v1/quote?symbol=AAPL'`,
  "/v1/dex/liquidity": `curl '${API_URL}/v1/dex/liquidity?token=0x0Bd7D308f8E1639FAb988df18A8011f41EAcAD73&pair=0x5fc5360D0400a0Fd4f2af552ADD042D716F1d168'`,
};

/** Built from the API's own OpenAPI document, so it cannot disagree with what the server accepts. */
export function ApiReference({ part }: { part: "endpoints" | "tiers" }) {
  const spec = useApi<Spec>(part === "endpoints" ? "/openapi.json" : null);
  const info = useApi<Info>(part === "tiers" ? "/v1/oracle/info" : null);
  const error = spec.error ?? info.error;
  if (error) return <p className="notice bad">{error.message}</p>;
  if (part === "tiers") {
    if (!info.data) return <p className="muted">Loading tiers…</p>;
    return (
      <div className="card scroll"><table><thead><tr><th>Tier</th><th className="num">Minimum stake (token units)</th><th className="num">Requests per minute</th><th className="num">Discount</th><th className="num">Queue priority when busy</th></tr></thead><tbody>
        {info.data.tiers.map((t) => <tr key={t.tier}><td>{t.name}</td><td className="num">{t.minimumStake ?? "Staking not configured"}</td><td className="num">{t.requestsPerMinute.toLocaleString("en-US")}</td><td className="num">{t.discountBps / 100}%</td><td className="num">{t.queuePriority}</td></tr>)}
      </tbody></table></div>
    );
  }
  if (!spec.data) return <p className="muted">Loading endpoints…</p>;
  return (
    <>
      <p>Generated from <a className="link" href={`${API_URL}/openapi.json`}>openapi.json</a>. Agents can read <a className="link" href={`${API_URL}/llms.txt`}>llms.txt</a>.</p>
      <div className="card">
        {Object.entries(spec.data.paths).flatMap(([path, methods]) => Object.entries(methods).map(([method, op]) => {
          const body = op.requestBody?.content["application/json"].schema;
          const inputs = [
            ...(op.parameters ?? []).filter((p) => p.in !== "header").map((p) => ({ ...p.schema, name: p.name, required: p.required, description: p.description })),
            ...Object.entries(body?.properties ?? {}).map(([name, s]) => ({ ...s, name, required: body?.required?.includes(name) ?? false })),
          ];
          const example = EXAMPLES[path];
          return (
            <article className="endpoint" key={method + path}>
              <header><span className="badge">{method.toUpperCase()}</span><h3 className="mono">{path}</h3><span className={`badge ${op["x-price-usdg"] ? "violet" : ""}`}>{op["x-price-usdg"] ? `${op["x-price-usdg"]} USDG` : "Free"}</span></header>
              <p>{(op.description ?? op.summary).replaceAll("`", "")}</p>
              {inputs.length > 0 && (
                <dl className="facts">{inputs.map((i) => (
                  <div key={i.name} style={{ display: "contents" }}><dt className="mono">{i.name}{i.required ? " *" : ""}</dt>
                    <dd>{i.description && `${i.description}.`}{i.enum ? <span className="muted"> {i.description ? "One of: " : ""}{i.enum.map((v) => JSON.stringify(v)).join(", ")}.</span> : null}{i.default !== undefined && !Array.isArray(i.default) ? <span className="muted"> Default {String(i.default)}.</span> : null}</dd></div>
                ))}</dl>
              )}
              {example && <Code text={example} label={`${path} example`} />}
            </article>
          );
        }))}
      </div>
    </>
  );
}
