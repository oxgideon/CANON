import { GeistMono } from "geist/font/mono";
import { GeistSans } from "geist/font/sans";
import type { Metadata, Viewport } from "next";
import type { ReactNode } from "react";
import { Nav } from "@/components/nav";
import { TestBanner } from "@/components/test-banner";
import { NETWORK } from "@/lib/network";
import "./globals.css";

export const metadata: Metadata = {
  title: NETWORK.test ? { default: "TEST | KYRO", template: "TEST | %s | KYRO" } : { default: "KYRO: signed data for AI agents", template: "%s | KYRO" },
  ...(NETWORK.test && { robots: { index: false, follow: false } }),
  applicationName: "KYRO",
  description: "Web and Robinhood Chain data, normalized and cryptographically signed, over REST and MCP.",
};
export const viewport: Viewport = { themeColor: "#101A12" };

export default function RootLayout({ children }: { children: ReactNode }) {
  return (
    <html lang="en" className={`${GeistSans.variable} ${GeistMono.variable}`}>
      <body>
        <TestBanner />
        <Nav />
        <main>{children}</main>
        <footer className="footer">
          <div className="wrap">
            <span>KYRO is an independent project. It is not affiliated with Robinhood.</span>
            <a href="/docs#verify">Verify a response</a>
            <a href="/receipts">Receipts</a>
          </div>
        </footer>
      </body>
    </html>
  );
}
