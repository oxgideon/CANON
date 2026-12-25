"use client";
import type { CanonicalEnvelope } from "@canon/core/verify";
import type { PaymentRequired } from "@x402/core/types";
import { type FormEvent, type ReactNode, useEffect, useState } from "react";
import { type ApiError, type Info, type Payment, type PaymentState, callOracle, useApi } from "@/lib/api";
import { MAINNET_ID, NETWORK } from "@/lib/network";
import { hasWallet, signPayment } from "@/lib/pay";
import { type Call, type Saved, UnresolvedPayments, collect, mayPayAgain } from "@/lib/payments";
import { EnvelopeView } from "./envelope";
import { Symbol } from "./logo";

type Phase = { is: "idle" } | { is: "busy"; label: string } | { is: "done"; envelope: CanonicalEnvelope } | { is: "failed"; code: string; message: string; saved?: Saved } | { is: "unpaid"; call: Call; terms: PaymentRequired; error?: string };

const payments = new UnresolvedPayments(() => localStorage);

/** Earlier versions of this page kept one payment, for one tab only. */
function adopt() {
  const OLD = "canon:pending-payment";
  try {
    const old = JSON.parse(sessionStorage.getItem(OLD) ?? "null") as Saved | null;
    if (old?.payment) payments.keep(old);
    sessionStorage.removeItem(OLD);
  } catch {
    // Storage is off, or the entry is damaged. It is left alone.
  }
}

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

  const [saved, setSaved] = useState<Saved[]>([]);

  useEffect(() => {
    adopt();
    const show = () => setSaved(payments.list());
    show();
    // Another tab has changed the list.
    window.addEventListener("storage", show);
    return () => window.removeEventListener("storage", show);
  }, []);
  const mustStay = saved.some((s) => s.onlyHere);
  useEffect(() => {
    if (!mustStay) return;
    const warn = (event: BeforeUnloadEvent) => event.preventDefault();
    window.addEventListener("beforeunload", warn);
    return () => window.removeEventListener("beforeunload", warn);
  }, [mustStay]);

  const run = async (call: Call, payment?: Payment) => {
    setPhase({ is: "busy", label: payment ? "Settling payment onchain…" : "Requesting…" });
    const ask = () => callOracle(call.path, call.init, payment);
    const mine = payment && { call, payment };
    try {
      const outcome = await (mine ? collect(mine, ask, payments) : ask());
      if ("envelope" in outcome) {
        setPhase({ is: "done", envelope: outcome.envelope });
        return void window.dispatchEvent(new Event("canon:receipt"));
      }
      const earlier = payments.for(call);
      if (earlier) return setPhase({ is: "failed", code: "PAYMENT_PENDING", message: earlier.last?.message ?? "You already signed a payment for this request, and it has no response yet.", saved: earlier });
      setPhase({ is: "unpaid", call, terms: outcome.paymentRequired, error: payment && outcome.paymentRequired.error });
    } catch (error) {
      setPhase({ is: "failed", code: (error as ApiError).code ?? "ERROR", message: (error as Error).message, saved: mine && payments.list().find((s) => s.payment.retrievalNonce === mine.payment.retrievalNonce) });
    } finally {
      setSaved(payments.list());
    }
  };
  const remove = (one: Saved) => {
    if (!window.confirm("Remove this payment from the browser? It is the only way to get the response, and the payment itself is not cancelled: it may have been charged, or still be.")) return;
    payments.forget(one);
    setSaved(payments.list());
    setPhase({ is: "idle" });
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
    <>
    {saved.length > 0 && <Unresolved saved={saved} busy={busy} onAsk={(s) => void run(s.call, s.payment)} onRemove={remove} />}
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
            <Field label="Token address" hint={NETWORK.sampleToken ? "Filled in with a test stock" : "Filled in with WETH"}><input className="mono" name="token" defaultValue={NETWORK.sampleToken ?? "0x0Bd7D308f8E1639FAb988df18A8011f41EAcAD73"} required spellCheck={false} /></Field>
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
          {phase.is === "idle" && <div className="empty"><Symbol height={40} on="light" /><span>Run a request to see the signed response.</span></div>}
          {phase.is === "busy" && <div className="empty">{phase.label}</div>}
          {phase.is === "failed" && <Failed {...phase} onRetry={(s) => void run(s.call, s.payment)} />}
          {phase.is === "unpaid" && <Unpaid terms={phase.terms} error={phase.error} onPay={() => void pay(phase.call, phase.terms)} />}
          {phase.is === "done" && <EnvelopeView envelope={phase.envelope} />}
        </div>
      </div>
    </div>
    </>
  );
}

const STATE: Record<PaymentState["status"], string> = {
  not_submitted: "Not submitted yet. Asking again can charge it.", may_be_charged: "It may have been charged. Asking again cannot charge it twice.",
  charged_not_final: "Charged, but not final yet.", charged_final: "Charged.", never_charged_final: "Never charged.",
};

/** Payments stay here until there is a response or they can never be charged. Only the visitor removes them otherwise. */
function Unresolved({ saved, busy, onAsk, onRemove }: { saved: Saved[]; busy: boolean; onAsk: (saved: Saved) => void; onRemove: (saved: Saved) => void }) {
  return (
    <section className="notice" aria-label="Payments without a response" style={{ marginBottom: 16 }}>
      <strong>Payments without a response</strong>
      {saved.map((s) => (
        <div key={s.payment.retrievalNonce} style={{ marginTop: 12 }}>
          <span className="mono">{s.call.path}</span>
          <p>{STATE[s.last?.payment?.status ?? "may_be_charged"]}{s.last && mayPayAgain(s) && s.last.code !== "PAYMENT_REQUIRED" ? " Its response is no longer available." : ""}</p>
          {s.last?.payment?.authorizationNonce && <p>Authorization nonce <span className="mono">{s.last.payment.authorizationNonce}</span></p>}
          {s.onlyHere && <p>Your browser did not store this payment. Keep this page open until you have the response.</p>}
          <button type="button" className="button" disabled={busy} onClick={() => onAsk(s)}>Ask again</button> <button type="button" className="button" disabled={busy} onClick={() => onRemove(s)}>Remove</button>
        </div>
      ))}
    </section>
  );
}

function Failed({ code, message, saved, onRetry }: { code: string; message: string; saved?: Saved; onRetry: (saved: Saved) => void }) {
  return (
    <div className="notice bad">
      <strong className="mono">{code}</strong><br />{message}
      {saved && !mayPayAgain(saved) && <><p>Your payment is saved. Ask again with the same one, and you cannot be charged twice.</p><button type="button" className="button primary" onClick={() => onRetry(saved)}>Get my response</button></>}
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
        <strong>This call costs {price} {NETWORK.test ? "test USDG" : "USDG"}.</strong>
        <p>{NETWORK.walletKey ? "The shared test wallet" : "Your wallet"} signs a one-time USDG authorization for exactly this amount. You pay no gas. KYRO submits it once your response is ready. If the reply gets lost, this page keeps the payment, and you can ask again without paying twice.</p>
        {hasWallet() ? <button type="button" className="button primary" onClick={onPay}>Pay {price} {NETWORK.walletKey ? "test USDG" : "USDG"}</button> : <p style={{ marginTop: 8 }}>{NETWORK.chainId !== MAINNET_ID ? "This test environment has no test wallet." : "Install a browser wallet to pay here, or use an x402 client."}</p>}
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
