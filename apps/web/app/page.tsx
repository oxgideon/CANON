import Link from "next/link";
import { Integration } from "@/components/integration";
import { Metrics } from "@/components/metrics";
import { Receipts } from "@/components/receipts";
import { Sandbox } from "@/components/sandbox";

export default function Dashboard() {
  return (
    <>
      <div className="wrap hero">
        <div>
          <h1>Real data for AI agents.</h1>
          <p>CANON turns web documents and Robinhood Chain state into clean, typed JSON, and signs every response so your agent can check it before acting.</p>
          <div className="actions"><Link className="button primary" href="/sandbox">Open the sandbox</Link><Link className="button" href="/mcp">Connect an agent</Link></div>
        </div>
        <dl className="proof">
          <div><dt>Signature</dt><dd>Who produced this response, and that nothing in it changed</dd></div>
          <div><dt>Payment receipt</dt><dd>That the USDG transfer for it is on the chain</dd></div>
          <div><dt>Checkpoint proof</dt><dd>That its receipt was anchored onchain by a certain time</dd></div>
        </dl>
      </div>
      <Metrics />
      <section className="wrap section">
        <div className="head"><div><h2>Try the oracle</h2><p>Requests go to the live API. The signature is then checked again here, in your browser.</p></div></div>
        <Sandbox />
      </section>
      <section className="wrap section">
        <div className="head"><h2>Live receipts</h2><Link className="link" href="/receipts">All receipts</Link></div>
        <Receipts />
      </section>
      <section className="wrap section">
        <div className="head"><h2>Connect your agent</h2><Link className="link" href="/docs">API documentation</Link></div>
        <Integration />
      </section>
    </>
  );
}
