import type { Metadata } from "next";
import { Receipts } from "@/components/receipts";

export const metadata: Metadata = { title: "Receipts" };
export default function Page() {
  return (
    <div className="wrap page">
      <div className="head"><div><h1>Receipts</h1><p>One entry for every signed response that was delivered. The contents of responses are not stored or shown.</p></div></div>
      <Receipts full />
    </div>
  );
}
