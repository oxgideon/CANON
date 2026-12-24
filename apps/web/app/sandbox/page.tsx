import type { Metadata } from "next";
import { Sandbox } from "@/components/sandbox";
import { VerifyForm } from "@/components/verify-form";

export const metadata: Metadata = { title: "Sandbox" };
export default function Page() {
  return (
    <div className="wrap page">
      <div className="head"><div><h1>Sandbox</h1><p>Normalize a document or read Robinhood Chain, then inspect the signed response.</p></div></div>
      <Sandbox />
      <section className="section" id="verify" style={{ paddingBottom: 0 }}>
        <div className="head"><div><h2>Verify a response</h2><p>Paste an envelope to check its signature, its payment and its checkpoint. Change one character to see it fail.</p></div></div>
        <VerifyForm />
      </section>
    </div>
  );
}
