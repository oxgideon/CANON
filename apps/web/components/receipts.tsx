"use client";
import { ExplorerLink } from "./explorer-link";
import Link from "next/link";
import { useState } from "react";
import { ApiError, ENDPOINT_LABEL, type Receipt, ago, getJson, short, useApi } from "@/lib/api";
import { Code } from "./code";

type Page = { receipts: Receipt[]; nextCursor: string | null };

export function Freshness({ stale }: { stale: boolean }) {
  return <span className={`badge ${stale ? "warn" : "good"}`}>{stale ? "Stale" : "Fresh"}</span>;
}

export function Receipts({ full = false }: { full?: boolean }) {
  const [endpoint, setEndpoint] = useState("");
  const [paid, setPaid] = useState("");
  const [older, setOlder] = useState<Page | null>(null);
  const [moreError, setMoreError] = useState<string | null>(null);
  const [selected, setSelected] = useState<string | null>(null);
  const query = new URLSearchParams({ limit: full ? "25" : "6", ...(endpoint && { endpoint }), ...(paid && { paid }) });
  const { data, error } = useApi<Page>(`/v1/receipts?${query}`, 10_000);
  const detail = useApi<Receipt & { checkpointProof: { status: string } }>(selected && `/v1/receipts/${selected}`);

  // The live first page and older pages can overlap once new receipts arrive.
  const rows = [...new Map([...(data?.receipts ?? []), ...(older?.receipts ?? [])].map((r) => [r.id, r])).values()];
  const cursor = older ? older.nextCursor : data?.nextCursor;
  const filter = (set: (v: string) => void) => (event: { target: { value: string } }) => {
    set(event.target.value);
    setOlder(null);
  };
  const more = async () => {
    try {
      const page = await getJson<Page>(`/v1/receipts?${query}&cursor=${cursor}`);
      setOlder((old) => ({ receipts: [...(old?.receipts ?? []), ...page.receipts], nextCursor: page.nextCursor }));
      setMoreError(null);
    } catch (e) {
      setMoreError((e as ApiError).message);
    }
  };

  return (
    <div className="stack">
      {full && (
        <div className="row" style={{ maxWidth: 460 }}>
          <label className="field"><span>Type</span>
            <select value={endpoint} onChange={filter(setEndpoint)}><option value="">All types</option>{Object.entries(ENDPOINT_LABEL).map(([k, l]) => <option key={k} value={k}>{l}</option>)}</select>
          </label>
          <label className="field"><span>Payment</span>
            <select value={paid} onChange={filter(setPaid)}><option value="">Any</option><option value="true">Paid</option><option value="false">Not paid</option></select>
          </label>
        </div>
      )}
      {(error || moreError) && <p className="notice bad" role="status">{error?.message ?? moreError}</p>}
      <div className="card scroll">
        <table>
          <thead><tr><th>Type</th><th>Payload hash</th><th>Source data</th><th>Payment</th><th>Checkpoint</th><th className="num">Issued</th>{full && <th><span className="muted">Details</span></th>}</tr></thead>
          <tbody>
            {rows.map((r) => (
              <tr key={r.id}>
                <td>{ENDPOINT_LABEL[r.endpoint] ?? r.endpoint}</td>
                <td className="mono" title={r.payloadHash}>{short(r.payloadHash, 8, 6)}</td>
                <td><Freshness stale={r.isStale} /></td>
                <td>{r.payment.status === "paid" ? <ExplorerLink href={r.payment.explorerUrl} title={r.payment.transactionHash}>{r.payment.amount.decimal} USDG</ExplorerLink> : <span className="muted">{r.payment.status === "reversed" ? "Undone by the chain" : "Not paid"}</span>}</td>
                <td>{r.checkpoint ? `#${r.checkpoint.id}` : <span className="muted">{r.payment.status === "reversed" || (r.payment.status === "paid" && r.payment.signedTransactionHash && !r.payment.correction) ? "Not anchored" : "Waiting"}</span>}</td>
                <td className="num" title={r.issuedAt}>{ago(r.issuedAt)}</td>
                {full && <td><button type="button" className="button small" aria-expanded={selected === r.id} onClick={() => setSelected(selected === r.id ? null : r.id)}>{selected === r.id ? "Hide" : "View"}</button></td>}
              </tr>
            ))}
            {rows.length === 0 && (
              <tr><td className="center" colSpan={full ? 7 : 6}>{!data ? (error ? "Receipts could not be loaded." : "Loading receipts…") : endpoint || paid ? "No receipts match these filters." : <>No calls recorded yet. <Link className="link" href="/sandbox">Make the first one</Link>.</>}</td></tr>
            )}
          </tbody>
        </table>
      </div>
      {full && cursor && <div><button type="button" className="button" onClick={more}>Load older receipts</button></div>}
      {selected && (
        <div className="stack" aria-live="polite">
          <h3>Receipt {selected}</h3>
          {detail.data?.id === selected ? <Code json text={JSON.stringify(detail.data, null, 2)} label="receipt" /> : <p className="muted">{detail.error?.message ?? "Loading…"}</p>}
        </div>
      )}
    </div>
  );
}
