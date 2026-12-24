"use client";
import type { CanonicalEnvelope } from "@canon/core/verify";
import type { PaymentRequired } from "@x402/core/types";
import { type FormEvent, type ReactNode, useEffect, useState } from "react";
import { ApiError, type Info, type Payment, callOracle, canRetry, useApi } from "@/lib/api";
import { hasWallet, signPayment } from "@/lib/pay";
import { EnvelopeView } from "./envelope";
import { Symbol } from "./logo";

type Call = { path: string; init?: RequestInit };
type Paid = { call: Call; payment: Payment };
type Phase = { is: "idle" } | { is: "busy"; label: string } | { is: "done"; envelope: CanonicalEnvelope } | { is: "failed"; code: string; message: string; paid?: Paid } | { is: "unpaid"; call: Call; terms: PaymentRequired; error?: string };

// A payment without its response yet. Kept for this tab, so that a reload does not lose something already paid for.
const PENDING = "canon:pending-payment";
const keep = (paid: Paid | null) => {
  try {
    if (paid) sessionStorage.setItem(PENDING, JSON.stringify(paid));
    else sessionStorage.removeItem(PENDING);
  } catch {
    // Storage is off or full. The payment is still held on the page.
  }
};
const pending = (): Paid | null => {
  try {
    return JSON.parse(sessionStorage.getItem(PENDING) ?? "null");
  } catch {
    return null;
  }
};

const SAMPLES: Record<string, string> = {
  csv: 'Trade Date,Ticker,"Closing Price",Change %,Volume\n2026-01-02, ACME ,"$1,234.50",1.25%,"1,204,500"\n2026-01-03,ACME,"$1,229.10",-0.44%,N/A\n',
  json: '{\n  "meta": { "page": 1 },\n  "data": [\n    { "orderId": 12345678901234567890, "price": 0.10, "filled": true }\n  ]\n}',
  xml: '<report>\n  <row id="007"><Region>North</Region><Total>1,200.50</Total></row>\n  <row id="008"><Region>South</Region><Total>980.00</Total></row>\n</report>',
  rss: '<rss version="2.0"><channel><title>Example feed</title>\n<item><title>First &amp; only item</title><link>https://example.com/1</link>\n<pubDate>Fri, 02 Jan 2026 10:00:00 GMT</pubDate></item></channel></rss>',
  atom: '<feed xmlns="http://www.w3.org/2005/Atom"><title>Example feed</title><updated>2026-01-02T10:00:00Z</updated>\n<entry><id>urn:1</id><title>First entry</title><link href="https://example.com/1"/></entry></feed>',
};
const FORMAT_LABEL: Record<string, string> = { csv: "CSV", json: "JSON", xml: "XML", rss: "RSS", atom: "Atom", "sec-edgar": "SEC EDGAR" };
const TABS = [["normalize", "Web2 normalizer"], ["quote", "Stock quote"], ["dex", "DEX liquidity"], ["wallet", "Wallet state"], ["tx", "Decode transaction"]] as const;
type Tab = (typeof TABS)[number][0];

const get = (path: string, form: FormData): Call => {
  const params = new URLSearchParams();
  for (const [name, value] of form) if (typeof value === "string" && value.trim()) params.set(name, value.trim());
  return { path: `${path}?${params}` };
};

function Field({ label, hint, children }: { label: string; hint?: string; children: ReactNode }) {
  return <label className="field"><span>{label}</span>{children}{hint && <small>{hint}</small>}</label>;
}

export function Sandbox() {
  const [tab, setTab] = useState<Tab>("normalize");
  const [phase, setPhase] = useState<Phase>({ is: "idle" });
  const { data: info } = useApi<Info>("/v1/oracle/info");
  const busy = phase.is === "busy";

  useEffect(() => {
    const paid = pending();
    if (paid) setPhase({ is: "failed", code: "PAYMENT_PENDING", message: "An earlier payment has no response yet.", paid });
  }, []);

  const run = async (call: Call, payment?: Payment) => {
    setPhase({ is: "busy", label: payment ? "Settling payment onchain…" : "Requesting…" });
    const paid = payment && { call, payment };
    if (paid) keep(paid);
    try {
      const attempt = () => callOracle(call.path, call.init, payment);
      let outcome: Awaited<ReturnType<typeof attempt>> | undefined;
      // The same payment is sent each time, so it is charged once and gets one response.
      for (let tries = 1; !outcome; tries++) {
        try {
          outcome = await attempt();
        } catch (error) {
          if (!payment || tries === 3 || !(error instanceof ApiError) || !canRetry(error)) throw error;
          await new Promise((resolve) => setTimeout(resolve, 2000));
        }
      }
      if (paid) keep(null);
      if ("paymentRequired" in outcome) return setPhase({ is: "unpaid", call, terms: outcome.paymentRequired, error: payment && outcome.paymentRequired.error });
      setPhase({ is: "done", envelope: outcome.envelope });
      window.dispatchEvent(new Event("canon:receipt"));
    } catch (error) {
      const again = paid && error instanceof ApiError && canRetry(error);
      if (paid && !again) keep(null);
      setPhase({ is: "failed", code: (error as ApiError).code ?? "ERROR", message: (error as Error).message, ...(again && { paid }) });
    }
  };
  const pay = async (call: Call, terms: PaymentRequired) => {
    setPhase({ is: "busy", label: "Waiting for your wallet…" });
    let payment: Payment;
    try {
      payment = await signPayment(terms, info?.chain.explorerUrl ?? "https://robinhoodchain.blockscout.com");
    } catch (error) {
      return setPhase({ is: "unpaid", call, terms, error: (error as { shortMessage?: string }).shortMessage ?? (error as Error).message });
    }
    await run(call, payment);
  };
  const choose = (next: Tab) => {
    setTab(next);
    setPhase({ is: "idle" });
  };
  const submit = (build: (form: FormData) => Call) => (event: FormEvent<HTMLFormElement>) => {
    event.preventDefault();
    void run(build(new FormData(event.currentTarget)));
  };
  const button = <div><button className="button primary" disabled={busy}>{busy ? "Working…" : "Run request"}</button></div>;

  return (
    <div className="card">
      <div className="tabs" role="tablist" aria-label="Data source">
        {TABS.map(([id, label]) => <button key={id} type="button" role="tab" id={`tab-${id}`} aria-selected={tab === id} aria-controls="sandbox-panel" onClick={() => choose(id)}>{label}</button>)}
      </div>
      <div className="split" id="sandbox-panel" role="tabpanel" aria-labelledby={`tab-${tab}`}>
        {tab === "normalize" && <Normalizer onRun={(call) => void run(call)} edgar={info?.sources.secEdgar ?? null}>{button}</Normalizer>}
        {tab === "quote" && (
          <form key="quote" onSubmit={submit((form) => get("/v1/quote", form))}>
            <Field label="Ticker" hint={info ? `Onchain feeds configured: ${info.sources.equitiesWithFeeds.join(", ") || "none"}` : undefined}><input name="symbol" defaultValue="AAPL" required maxLength={10} autoComplete="off" /></Field>
            <Field label="Source">
              <select name="source" defaultValue="auto">
                <option value="auto">Automatic</option>
                {[["chainlink", "Chainlink (onchain)"], ["finnhub", "Finnhub"], ["twelvedata", "Twelve Data"]].map(([id = "", name]) => {
                  const off = info && !info.sources.quotes.includes(id);
                  return <option key={id} value={id} disabled={Boolean(off)}>{name}{off ? " (no API key configured)" : ""}</option>;
                })}
              </select>
            </Field>
            {button}
          </form>
        )}
        {tab === "dex" && (
          <form key="dex" onSubmit={submit((form) => get("/v1/dex/liquidity", form))}>
            <Field label="Token address" hint="Filled in with WETH"><input className="mono" name="token" defaultValue="0x0Bd7D308f8E1639FAb988df18A8011f41EAcAD73" required spellCheck={false} /></Field>
            <Field label="Pair token address (optional)" hint="The price is given in this token. USDG if left empty"><input className="mono" name="pair" spellCheck={false} /></Field>
            <Field label="Venue"><select name="venue"><option value="all">All venues</option><option value="uniswap-v2">Uniswap v2</option><option value="uniswap-v3">Uniswap v3</option><option value="uniswap-v4">Uniswap v4</option><option value="aero">Aero</option><option value="ramses">Ramses</option></select></Field>
            {button}
          </form>
        )}
        {tab === "wallet" && (
          <form key="wallet" onSubmit={submit((form) => get("/v1/wallet/state", form))}>
            <Field label="Address"><input className="mono" name="address" placeholder="0x…" required spellCheck={false} /></Field>
            <Field label="Extra token addresses (optional)" hint="Separate with commas, at most 25"><input className="mono" name="tokens" spellCheck={false} /></Field>
            {button}
          </form>
        )}
        {tab === "tx" && (
          <form key="tx" onSubmit={submit((form) => get("/v1/tx/decode", form))}>
            <Field label="Transaction hash"><input className="mono" name="hash" placeholder="0x…" required pattern="0x[0-9a-fA-F]{64}" title="0x followed by 64 hex digits" spellCheck={false} /></Field>
            {button}
          </form>
        )}
        <div className="result" aria-live="polite" aria-busy={busy}>
          {phase.is === "idle" && <div className="empty"><Symbol size={36} /><span>Run a request to see the signed response.</span></div>}
          {phase.is === "busy" && <div className="empty">{phase.label}</div>}
          {phase.is === "failed" && <Failed {...phase} onRetry={(paid) => void run(paid.call, paid.payment)} />}
          {phase.is === "unpaid" && <Unpaid terms={phase.terms} error={phase.error} onPay={() => void pay(phase.call, phase.terms)} />}
          {phase.is === "done" && <EnvelopeView envelope={phase.envelope} />}
        </div>
      </div>
    </div>
  );
}

function Failed({ code, message, paid, onRetry }: { code: string; message: string; paid?: Paid; onRetry: (paid: Paid) => void }) {
  return (
    <div className="notice bad">
      <strong className="mono">{code}</strong><br />{message}
      {paid && <><p>Ask again with the same payment. You cannot be charged twice.</p><button type="button" className="button primary" onClick={() => onRetry(paid)}>Get my response</button></>}
    </div>
  );
}

function Unpaid({ terms, error, onPay }: { terms: PaymentRequired; error?: string; onPay: () => void }) {
  const offer = terms.accepts[0];
  if (!offer) return <div className="notice bad">Payment is required, but the API offered no terms.</div>;
  const cents = offer.amount.padStart(7, "0");
  const price = `${cents.slice(0, -6)}.${cents.slice(-6)}`.replace(/\.?0+$/, "");
  return (
    <div className="stack">
      {error && <p className="notice bad">{error}</p>}
      <div className="notice">
        <strong>This call costs {price} USDG.</strong>
        <p>Your wallet signs a one-time USDG authorization for exactly this amount. You pay no gas, and you are charged only if data is returned.</p>
        {hasWallet() ? <button type="button" className="button primary" onClick={onPay}>Pay {price} USDG</button> : <p style={{ marginTop: 8 }}>Install a browser wallet to pay here, or use an x402 client.</p>}
      </div>
      <dl className="facts">
        <dt>Network</dt><dd className="mono">{offer.network}</dd><dt>Token</dt><dd className="mono">{offer.asset}</dd><dt>Pay to</dt><dd className="mono">{offer.payTo}</dd>
      </dl>
    </div>
  );
}

function Normalizer({ onRun, edgar, children }: { onRun: (call: Call) => void; edgar: boolean | null; children: ReactNode }) {
  const [format, setFormat] = useState("csv");
  const [mode, setMode] = useState<"content" | "url">("content");
  const [content, setContent] = useState(SAMPLES.csv ?? "");
  const isEdgar = format === "sec-edgar";
  const change = (next: string) => {
    // Swap in the sample for the new format, unless the visitor has typed something of their own.
    if (content === "" || Object.values(SAMPLES).includes(content)) setContent(SAMPLES[next] ?? "");
    setFormat(next);
  };
  const submit = (event: FormEvent<HTMLFormElement>) => {
    event.preventDefault();
    const form = new FormData(event.currentTarget);
    const text = (name: string) => String(form.get(name) ?? "").trim() || undefined;
    const body = isEdgar ? { format, ticker: text("ticker"), form: text("form"), concept: text("concept"), limit: 20 }
      : { format, ...(mode === "url" ? { url: text("url") } : { content }) };
    onRun({ path: "/v1/normalize", init: { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(body) } });
  };
  return (
    <form onSubmit={submit}>
      <Field label="Format"><select value={format} onChange={(e) => change(e.target.value)}>{Object.entries(FORMAT_LABEL).map(([id, label]) => <option key={id} value={id}>{label}</option>)}</select></Field>
      {isEdgar ? (
        <>
          {edgar === false && <p className="notice">SEC retrieval is turned off on this server because SEC_USER_AGENT is not set.</p>}
          <Field label="Ticker"><input name="ticker" defaultValue="AAPL" required maxLength={10} /></Field>
          <div className="row">
            <Field label="Form (optional)"><input name="form" placeholder="10-K" /></Field>
            <Field label="Concept (optional)"><input name="concept" placeholder="us-gaap/Assets" /></Field>
          </div>
        </>
      ) : (
        <>
          <div className="segment" role="group" aria-label="Document source">
            <label><input type="radio" checked={mode === "content"} onChange={() => setMode("content")} />Paste document</label>
            <label><input type="radio" checked={mode === "url"} onChange={() => setMode("url")} />From URL</label>
          </div>
          {mode === "content" ? <Field label="Document"><textarea value={content} onChange={(e) => setContent(e.target.value)} required spellCheck={false} /></Field>
            : <Field label="Document URL" hint="Public https addresses only"><input name="url" type="url" placeholder="https://" pattern="https://.*" title="An https URL" required /></Field>}
        </>
      )}
      {children}
    </form>
  );
}
