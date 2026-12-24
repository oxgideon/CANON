"use client";
import { type Stats, ago, short, useApi } from "@/lib/api";

export function Metrics() {
  const { data, error } = useApi<Stats>("/v1/stats", 10_000);
  // A dash means "not known". Zero is shown only when the API says zero.
  const show = (value: string | undefined) => value ?? "–";
  const checkpoint = data?.checkpoint;
  const vault = data?.feeVault;
  const latest = checkpoint?.latest;
  return (
    <div className="wrap">
      <div className="metrics">
        <div className="metric"><div className="label">Verified calls</div><div className="value">{show(data?.verifiedCalls.toLocaleString("en-US"))}</div><div className="note">Signed and checked on delivery</div></div>
        <div className="metric"><div className="label">Paid calls</div><div className="value">{show(data?.paidCalls.toLocaleString("en-US"))}</div><div className="note">Settlement confirmed onchain</div></div>
        <div className="metric"><div className="label">USDG fees</div><div className="value">{show(data?.usdgFees.decimal)}</div><div className="note">{vault?.collected && vault.unrouted ? `Fee vault: ${vault.collected.decimal} in total, ${vault.unrouted.decimal} not yet routed` : vault?.status === "unavailable" ? "Fee vault unreachable" : "Sum of confirmed payments"}</div></div>
        <div className="metric">
          <div className="label">Latest checkpoint</div>
          <div className="value">{latest ? `#${latest.id}` : checkpoint?.status === "ok" ? "0" : "–"}</div>
          <div className="note">
            {latest ? <><span className="mono">{short(latest.root)}</span>, {ago(latest.committedAt)}</>
              : checkpoint?.status === "ok" ? "None committed yet" : checkpoint?.status === "not_configured" ? "No registry configured" : checkpoint ? "Registry unreachable" : "Read from the chain"}
          </div>
        </div>
      </div>
      {error && <p className="notice bad" role="status" style={{ marginTop: 16 }}>{error.message}. {data ? "Showing the last values received." : ""}</p>}
    </div>
  );
}
