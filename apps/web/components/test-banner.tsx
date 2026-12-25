import { NETWORK } from "@/lib/network";

/** On every page of a test environment, and it cannot be closed. */
export function TestBanner() {
  if (!NETWORK.test) return null;
  return (
    <div className="test-banner" role="note" aria-label="Test environment">
      <strong>TEST ENVIRONMENT</strong>
      <span>Prices, balances and USDG here are invented and worthless. Nothing is real, and nothing is on Robinhood Chain. Do not connect a wallet of your own.</span>
    </div>
  );
}
