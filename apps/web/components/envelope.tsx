"use client";
import { type CanonicalEnvelope, type VerificationResult, verifyCanonicalEnvelope } from "@canon/core/verify";
import { useEffect, useState } from "react";
import { type Info, PINNED_SIGNER, short, useApi } from "@/lib/api";
import { Code } from "./code";
import { Freshness } from "./receipts";

/** Shows a response, with its signature checked in this browser rather than by the API. */
export function EnvelopeView({ envelope }: { envelope: CanonicalEnvelope }) {
  const { data: info, error } = useApi<Info>(PINNED_SIGNER ? null : "/v1/oracle/info");
  const signer = PINNED_SIGNER ?? info?.signer.address;
  const [result, setResult] = useState<VerificationResult | null>(null);
  const { attestation } = envelope;
  const [full, setFull] = useState(false);
  useEffect(() => {
    if (!signer) return;
    let current = true;
    const check = () => verifyCanonicalEnvelope(envelope, signer).then((r) => current && setResult(r));
    setResult(null);
    void check();
    const timer = setInterval(check, 5000); // expiry changes while the page is open
    return () => {
      current = false;
      clearInterval(timer);
    };
  }, [envelope, signer]);

  return (
    <div className="stack">
      <div className="badges" role="status">
        {!result ? <span className="badge">{error ? "Signer unknown, not checked" : "Checking signature…"}</span>
          : result.valid ? <span className="badge good">Signature verified</span> : <span className="badge bad">Signature invalid</span>}
        <Freshness stale={envelope.isStale || Boolean(result?.staleNow)} />
        {result?.expired && <span className="badge warn">Expired</span>}
      </div>
      {result && !result.valid && <p className="notice bad">{result.reason}</p>}
      <dl className="facts">
        <dt>Signer</dt><dd className="mono" title={attestation.signer}>{short(attestation.signer, 8, 6)} <span className="muted">({PINNED_SIGNER ? "pinned in this app" : "as published by this API"})</span></dd>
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
