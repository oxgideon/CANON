"use client";
import { type VerificationResult, verifyCanonicalEnvelope } from "@canon/core/verify";
import { type FormEvent, useState } from "react";
import { type Info, PINNED_SIGNER, type PaymentView, getJson, postJson } from "@/lib/api";

interface Report { paymentReceipt: PaymentView | null; checkpointProof: { status: string; checkpointId?: string } | null }
const CHECKPOINT: Record<string, [string, string]> = {
  proven: ["good", "Included, confirmed by the registry contract"], not_checkpointed: ["", "Not anchored yet"], excluded: ["", "Not anchored: the chain changed after signing"],
  mismatch: ["bad", "The registry rejected the proof"], unavailable: ["warn", "The registry could not be checked"],
};

export function VerifyForm() {
  const [local, setLocal] = useState<{ result: VerificationResult; signer: string } | null>(null);
  const [report, setReport] = useState<Report | null>(null);
  const [error, setError] = useState<string | null>(null);
  const submit = async (event: FormEvent<HTMLFormElement>) => {
    event.preventDefault();
    const text = String(new FormData(event.currentTarget).get("envelope"));
    setLocal(null);
    setReport(null);
    setError(null);
    try {
      let envelope: unknown;
      try {
        envelope = JSON.parse(text);
      } catch {
        throw new Error("That is not valid JSON");
      }
      const signer = PINNED_SIGNER ?? (await getJson<Info>("/v1/oracle/info")).signer.address;
      setLocal({ result: await verifyCanonicalEnvelope(envelope, signer), signer });
      setReport(await postJson<Report>("/v1/verify", { envelope }));
    } catch (e) {
      setError((e as Error).message);
    }
  };
  const payment = report?.paymentReceipt;
  const [tone = "", text = ""] = CHECKPOINT[report?.checkpointProof?.status ?? ""] ?? [];
  return (
    <div className="card split">
      <form onSubmit={submit}>
        <label className="field"><span>Signed envelope</span><textarea name="envelope" required spellCheck={false} placeholder='{"schemaVersion":"canon/2", …}' /></label>
        <div><button className="button primary">Verify</button></div>
      </form>
      <div className="result" aria-live="polite">
        {error && <p className="notice bad">{error}</p>}
        {!local && !error && <div className="empty">The three results appear here.</div>}
        {local && (
          <dl className="facts" style={{ gap: "14px 20px" }}>
            <dt>Signature</dt>
            <dd><span className={`badge ${local.result.valid ? "good" : "bad"}`}>{local.result.valid ? "Verified" : "Invalid"}</span>{local.result.expired && <> <span className="badge warn">Expired</span></>}
              <div className="muted">{local.result.reason ?? <>Signed by <span className="mono">{local.signer}</span>. Checked in your browser.</>}</div></dd>
            {report && <>
              <dt>Payment receipt</dt>
              <dd>{!payment ? <span className="badge">No receipt here for this envelope</span> : payment.status === "paid" ? <><span className="badge good">Paid {payment.amount.decimal} USDG</span> <a className="link" href={payment.explorerUrl} target="_blank" rel="noreferrer">Transaction</a>{payment.signedTransactionHash && <div className="muted">A chain reorganization moved this payment. The envelope names a transaction that no longer exists.{payment.correction !== null && " The receipt holds an attestation that was signed again for the new one."}</div>}</> : <span className="badge">{payment.status === "reversed" ? "Payment undone by the chain" : "Not a paid call"}</span>}</dd>
              <dt>Checkpoint proof</dt>
              <dd><span className={`badge ${tone}`}>{text || "No receipt here for this envelope"}</span>{report.checkpointProof?.checkpointId && <> #{report.checkpointProof.checkpointId}</>}</dd>
            </>}
          </dl>
        )}
      </div>
    </div>
  );
}
