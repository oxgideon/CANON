import type { Metadata } from "next";
import { ApiReference } from "@/components/api-reference";
import { Code } from "@/components/code";
import { NETWORK } from "@/lib/network";

export const metadata: Metadata = { title: "API Docs" };

const ENVELOPE = `{
  "schemaVersion": "canon/3",
  "endpoint": "/v1/quote",
  "sourceType": "web | onchain | inline | mixed",
  "request": { … },       // the request this answers
  "sources": [ … ],       // where, when, latency, block or content hash
  "observedAt": "…", "maxAgeSeconds": 86400, "isStale": false,
  "data": { … },          // the normalized result
  "validation": { "status": "passed", "checks": [ … ], "warnings": [ … ] },
  "attestation": {
    "chainId": ${NETWORK.chainId}, "signer": "0x…",
    "payloadHash": "0x…", // keccak256 of the RFC 8785 form of everything above
    "nonce": "0x…",
    "paymentTransactionHash": "0x…", "paymentAuthorizationNonce": "0x…", // null if free
    "issuedAt": "…", "expiresAt": "…",
    "signature": "0x…"    // EIP-712
  },
  "release": { … }        // paid responses only: what shows that this one counts
}`;
const VERIFY = `import { followLists, verifyPaidResponse } from "@canon/core/register";
import { ReplayGuard } from "@canon/core/verify";

const { lists } = await (await fetch(API_URL + "/v1/operators")).json();
const rules = await followLists(TRUSTED_LIST, lists);   // { version, hash } from your own configuration
const check = await verifyPaidResponse(envelope, { rules, client, payer, endpoint }); // client: your own viem client
if (check.status !== "valid") throw new Error(check.reason); // "invalid", or "payment not verified"
if (check.expired) throw new Error("too old to act on"); // authentic, but past expiresAt
if (!replayGuard.accept(envelope)) throw new Error("already used");`;
const ACCESS = `const timestamp = Math.floor(Date.now() / 1000);
const signature = await account.signTypedData({
  domain: { name: "CANON Access", version: "1", chainId: ${NETWORK.chainId} },
  types: { AccessRequest: [
    { name: "wallet", type: "address" },
    { name: "audience", type: "string" },   // this API's public URL
    { name: "timestamp", type: "uint64" },
  ] },
  primaryType: "AccessRequest",
  message: { wallet: account.address, audience: API_URL, timestamp: BigInt(timestamp) },
});
// Headers: x-canon-wallet, x-canon-timestamp, x-canon-signature`;

export default function Page() {
  return (
    <div className="wrap page">
      <div className="head"><div><h1>API documentation</h1><p>Five data endpoints return signed envelopes. Everything else is free and unsigned.</p></div></div>
      <div className="doc">
        <nav className="toc" aria-label="On this page"><a href="#endpoints">Endpoints</a><a href="#envelope">Envelope</a><a href="#verify">Verification</a><a href="#payment">Payment</a><a href="#access">Access tiers</a><a href="#errors">Errors</a></nav>
        <div className="stack wide">
          <section id="endpoints" className="stack"><h2>Endpoints</h2><ApiReference part="endpoints" /></section>
          <section id="envelope" className="stack">
            <h2>Envelope</h2>
            <p>Prices, balances and other quantities are exact decimal strings. Token amounts also give integer <code>units</code> and <code>decimals</code>. JSON numbers are used only for small integers.</p>
            <Code text={ENVELOPE} label="envelope outline" />
          </section>
          <section id="verify" className="stack">
            <h2>Verification</h2>
            <p>A paid response counts only if the API, the payment checker and two keepers all signed it, if your own provider of the chain shows the payment, and if the response is in the public register. Whose signatures count follows from the list of operators in your own configuration, never from the response that you are checking.</p>
            <p>Without a connection to the chain the answer is <code>payment not verified</code>, and never <code>valid</code>. A response that nobody paid for has null payment fields and one signature, by another key: check that one with <code>verifyCanonicalEnvelope</code> from <code>@canon/core/verify</code>. If you paid, do not accept it.</p>
            <p className="muted">Packages, headers, tools and the names inside signatures say <code>canon</code>. That is a technical name. It stays, because existing signatures depend on it.</p>
            <Code text={VERIFY} label="verification example" />
            <p>Three separate things can be proven, and none stands in for another:</p>
            <ol className="steps">
              <li><strong>Signatures.</strong> KYRO released this exact response. They do not prove that the source was right.</li>
              <li><strong>Payment.</strong> A USDG transfer paid for the call. The response names the transaction, but only the chain proves it.</li>
              <li><strong>Checkpoint proof.</strong> The receipt was included in a Merkle root committed to the registry.</li>
            </ol>
          </section>
          <section id="payment" className="stack">
            <h2>Payment</h2>
            <p>Paid calls use x402 version 2 with the <code>exact</code> scheme and USDG. An unpaid request gets a 402 response with terms in the <code>PAYMENT-REQUIRED</code> header. Sign them with <code>createCanonPayment</code> from <code>@canon/core/pay</code>, and retry with <code>PAYMENT-SIGNATURE</code> and <code>X-Canon-Retrieval-Nonce</code>. The response then includes <code>PAYMENT-RESPONSE</code> with the transaction hash.</p>
            <p>The retrieval nonce is a random 32-byte secret that you make for each payment: <code>0x</code> and 64 lowercase hex digits. Over MCP it goes in <code>_meta["canon/retrieval-nonce"]</code>. The nonce of the payment itself is made from this secret and from the deployment named in the terms, so an ordinary x402 client, which picks a random one, is refused before its payment is submitted. Payments are public onchain, so this secret is what proves that a response is yours.</p>
            <p>KYRO submits your payment only after the exact response has been saved. If the reply is lost, repeat the same request with the same payment and nonce, for up to 30 days. You get the same bytes, and the token accepts a payment only once.</p>
            <p>Every error about a request with a payment has a <code>payment</code> field. Its <code>status</code> says what the chain shows, whatever the error is:</p>
            <div className="card scroll"><table><thead><tr><th>payment.status</th><th>Meaning</th><th>What to do</th></tr></thead><tbody>
              {[["not_submitted", "KYRO has not submitted it. It can still be used until it expires.", "Repeat the request with the same payment. Sign another only if the answer is a 402."], ["may_be_charged", "It is not certain yet, or could not be checked.", "Repeat the request with the same payment. Do not sign another."], ["charged_not_final", "It was charged, and a reorganization could still undo that.", "Repeat the request with the same payment. Do not sign another."], ["charged_final", "It was charged, for good.", "Repeat the request with the same payment, unless the error is RESPONSE_EXPIRED or REFUND_DUE."], ["never_charged_final", "It was not charged and never will be. A finalized block shows it.", "Sign a new payment if you still want the data."]].map(([status, meaning, todo]) => <tr key={status}><td className="mono">{status}</td><td className="wraps">{meaning}</td><td className="wraps">{todo}</td></tr>)}
            </tbody></table></div>
            <p>The details are only for a request that proves to come from the payer. Any other request about a payment on record gets <code>may_be_charged</code>. Keep a payment and its nonce until you have the response or the status is <code>never_charged_final</code>.</p>
          </section>
          <section id="access" className="stack">
            <h2>Access tiers</h2>
            <p>Staking raises your rate limit and lowers prices. Prove control of the staking wallet by signing a request that is valid for five minutes.</p>
            <ApiReference part="tiers" />
            <p>Limits and queue priority apply within one API instance. If the operator runs several, a busy instance does not see requests waiting at another.</p>
            <Code text={ACCESS} label="access example" />
          </section>
          <section id="errors" className="stack">
            <h2>Errors</h2>
            <p>Errors look like <code>{`{"error": {"code": "…", "message": "…"}}`}</code>. If a source is down or not configured, you get an error and never a substitute value.</p>
            <div className="card scroll"><table><thead><tr><th>Code</th><th>HTTP</th><th>Meaning</th></tr></thead><tbody>
              {[["INVALID_REQUEST", 400, "The input is wrong."], ["UNAUTHORIZED", 401, "The access signature or origin was rejected."], ["NOT_FOUND", 404, "The source has no such item."], ["PAYMENT_MISMATCH", 403, "The payment belongs to another request or another retrieval nonce."], ["NONCE_REUSED", 409, "The X-Canon-Nonce was used before."], ["PAYMENT_IN_PROGRESS", 409, "Another request is working on this payment. Retry with the same payment."], ["PAYMENT_HELD", 409, "The payment waits for the operator. Do not sign another."], ["RESPONSE_EXPIRED", 410, "The response was signed, but is no longer kept."], ["REFUND_DUE", 410, "No response was signed for this payment. The operator refunds it by hand."], ["PARSE_FAILED", 422, "The document does not match its format."], ["RATE_LIMITED", 429, "Wait, or stake for a higher limit."], ["OVERLOADED", 503, "The service is busy. Retry shortly."], ["SOURCE_NOT_CONFIGURED", 501, "The operator has not set up this source."], ["UPSTREAM_INVALID", 502, "A source answered with something that failed KYRO's checks."], ["PAYMENT_ERROR", 502, "The payment is not complete, or was not accepted. Retry with the same payment and retrieval nonce."], ["UPSTREAM_UNAVAILABLE", 503, "A source could not be reached."]].map(([code, http, meaning]) => <tr key={code}><td className="mono">{code}</td><td>{http}</td><td className="wraps">{meaning}</td></tr>)}
            </tbody></table></div>
          </section>
        </div>
      </div>
    </div>
  );
}
