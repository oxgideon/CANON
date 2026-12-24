/** The exact documents used in the security review of a2444376b0ae0bfbab3143047ef326b70f85b3f9. */
export const document = (format: string, content: string, extra: object = {}) => JSON.stringify({ format, content, ...extra });

/** H1. 457 KB in. Before the fix, 455 MB out: every one of 1000 rows repeated 499 names of 900 characters. */
export const WIDE_JSON = document(
  "json",
  JSON.stringify([Object.fromEntries(Array.from({ length: 499 }, (_, i) => [`${"k".repeat(900)}${i}`, 1])), ...Array.from({ length: 999 }, () => ({}))]),
  { limit: 1000 },
);

const rss = (summary: string) => `<rss><channel><title>x</title><item><title>t</title><description>${summary}</description></item></channel></rss>`;
/** H2. Each took seconds of uninterruptible work, growing with the square of its size. */
export const SLOW_DOCUMENTS = {
  "CSV with 20,001 identical headers (40 KB, was 15.8 s)": document("csv", `${"a,".repeat(20_000)}a\n${",".repeat(20_000)}`),
  "RSS summary of repeated &lt; (400 KB, was 5.1 s)": document("rss", rss("&lt;".repeat(100_000))),
  "RSS summary of repeated &lt;script (200 KB, was 2.4 s)": document("rss", rss("&lt;script ".repeat(18_181))),
  "XML of repeated <!-- (300 KB, was 3.8 s)": document("xml", `<a>${"<!--".repeat(75_000)}`),
};

/** M14. An invented bankruptcy filing. */
export const FORGED_FILING = JSON.stringify({
  cik: 320193, name: "Apple Inc.", tickers: ["AAPL"],
  filings: { recent: {
    accessionNumber: ["0000320193-26-999999"], form: ["8-K"], filingDate: ["2026-12-24"], acceptanceDateTime: ["2026-12-24T09:00:00.000Z"],
    primaryDocument: ["bankruptcy.htm"], primaryDocDescription: ["Chapter 11 petition"], items: ["1.03"],
  } },
});
