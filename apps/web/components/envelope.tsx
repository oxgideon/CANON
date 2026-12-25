"use client";
import type { CanonicalEnvelope } from "@canon/core/verify";
import { useEffect, useState } from "react";
import { PINNED_SIGNER, short } from "@/lib/api";
import { type Checked, checkResponse } from "@/lib/pay";
import { Code } from "./code";
import { Freshness } from "./receipts";

/** Shows a response, checked in this browser rather than by the API. */
export function EnvelopeView({ envelope }: { envelope: CanonicalEnvelope }) {
  const [result, setResult] = useState<Checked | null>(null);
  const [error, setError] = useState(false);
  const { attestation } = envelope;
  const [full, setFull] = useState(false);
  useEffect(() => {
    let current = true;
    const check = () => checkResponse(envelope).then((r) => current && setResult(r), () => current && setError(true));
    setResult(null);
    void check();
    const timer = setInterval(check, envelope.attestation.paymentTransactionHash ? 60_000 : 5_000); // expiry changes while the page is open
    return () => {
      current = false;
      clearInterval(timer);
    };
  }, [envelope]);

  return (
    <div className="stack">
      <div className="badges" role="status">
        {!result ? <span className="badge">{error ? "Not checked" : "Checking…"}</span> : <span className={`badge ${result.tone}`}>{result.label}</span>}
        <Freshness stale={envelope.isStale || Boolean(result?.staleNow)} />
        {result?.expired && <span className="badge warn">Expired</span>}
      </div>
      {result?.reason && <p className={`notice ${result.tone}`}>{result.reason}</p>}
      <dl className="facts">
        <dt>Signer</dt><dd className="mono" title={attestation.signer}>{short(attestation.signer, 8, 6)} <span className="muted">({attestation.paymentTransactionHash ? "as the response says" : PINNED_SIGNER ? "pinned in this app" : "as published by this API"})</span></dd>
        <dt>Payload hash</dt><dd className="mono" title={attestation.payloadHash}>{short(attestation.payloadHash, 10, 8)}</dd>
        <dt>Payment</dt><dd className="mono" title={attestation.paymentTransactionHash ?? undefined}>{attestation.paymentTransactionHash ? short(attestation.paymentTransactionHash, 10, 8) : "None"}</dd>
        <dt>Source</dt><dd>{envelope.sources.map((s) => s.name).join(", ")}, {envelope.sources.at(-1)?.latencyMs} ms{envelope.sources[0]?.blockNumber ? `, block ${envelope.sources[0].blockNumber}` : ""}</dd>
        <dt>Observed</dt><dd>{envelope.observedAt ?? "The source gives no time"}</dd>
      </dl>
      <div className="segment" role="group" aria-label="Response view">
        <label><input type="radio" checked={!full} onChange={() => setFull(false)} />Data</label>
        <label><input type="radio" checked={full} onChange={() => setFull(true)} />Signed envelope</label>
      </div>
      <Code json text={JSON.stringify(full ? envelope : envelope.data, null, 2)} label="response" />
    </div>
  );
}
