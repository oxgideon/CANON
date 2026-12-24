import { describe, expect, it } from "vitest";
import { assertPublicHttpsUrl, DEFAULT_HTTP, isPublicAddress } from "../src/http.js";
import { normalize, normalizeInput } from "../src/normalize/index.js";
import { type DocumentOptions, type ParsedDocument, parseToJson } from "../src/normalize/document.js";
import { normalizeCsv, normalizeFeed, normalizeJson, normalizeXml } from "../src/normalize/parsers.js";
import { normalizeEdgar } from "../src/normalize/edgar.js";
import { buildPayload } from "../src/payload.js";
import { canonicalJson } from "../src/json.js";

const limit = 100;
const types = (t: { fields: { name: string; type: string }[] }) => Object.fromEntries(t.fields.map((f) => [f.name, f.type]));

describe("csv", () => {
  it("cleans messy financial data without losing precision", () => {
    const out = normalizeCsv(
      '\uFEFFTrade Date,Ticker ,"Closing Price",Change %,Net Income,Active,CIK\r\n2026-01-02, AAPL ,"$1,234.50",1.5%,"(1,200)",TRUE,0000320193\r\n2026-01-03,TSLA,$0.1000000000000000000001,-2%,300,false,0001318605\r\n,,,N/A,,,\r\n', { limit });
    expect(types(out)).toEqual({ trade_date: "date", ticker: "string", closing_price: "decimal", change: "decimal", net_income: "decimal", active: "boolean", cik: "string" });
    expect(out.records[0]).toEqual({ trade_date: "2026-01-02", ticker: "AAPL", closing_price: "1234.5", change: "1.5", net_income: "-1200", active: true, cik: "0000320193" });
    expect(out.records[1]?.closing_price).toBe("0.1000000000000000000001");
    expect(out.fields[2]).toMatchObject({ originalName: "Closing Price", unit: "USD", scale: 22, nullCount: 1 });
    expect(out.fields[3]?.unit).toBe("percent");
  });
  it("leaves ambiguous columns alone and says so", () => {
    const out = normalizeCsv("d,m,n\n03/04/2026,$1,1\n04/05/2026,€2,2\n05/06/2026,$3,x\n", { limit });
    expect(out.records[0]).toEqual({ d: "03/04/2026", m: "$1", n: "1" });
    expect(out.warnings.map((w) => [w.code, w.field])).toEqual([["ambiguous_dates", "d"], ["mixed_units", "m"], ["mostly_numeric", "n"]]);
  });
  it("detects delimiters, disambiguates headers and applies the limit", () => {
    const out = normalizeCsv("a;A;\n1;2;3\n4;5;6\n", { limit: 1 });
    expect(Object.keys(out.records[0] ?? {})).toEqual(["a", "a_2", "column_3"]);
    expect(out).toMatchObject({ recordCount: 2, returnedCount: 1 });
  });
  it("rejects ragged rows and empty input", () => {
    expect(() => normalizeCsv("a,b\n1\n", { limit })).toThrow(/Invalid CSV/);
    expect(() => normalizeCsv("\n", { limit })).toThrow(/header/);
  });
  it("does not accept impossible dates or zone-less times", () => {
    expect(types(normalizeCsv("a,b\n2026-02-31,2026-01-01 10:00:00\n", { limit }))).toEqual({ a: "string", b: "string" });
    expect(normalizeCsv("a\n2026-01-01T10:00:00+0200\n", { limit }).records[0]?.a).toBe("2026-01-01T08:00:00.000Z");
  });
});

describe("json", () => {
  it("keeps digits that a double would drop", () => {
    const out = normalizeJson('{"meta":{"n":1},"data":[{"id":12345678901234567890,"px":0.10,"deep":{"q":1e-7}}]}', { limit });
    expect(out.recordPath).toBe("data");
    expect(out.records[0]).toEqual({ id: "12345678901234567890", px: "0.1", deep: { q: "0.0000001" } });
  });
  it("handles scalars, single objects, paths and prototype keys", () => {
    expect(normalizeJson("[1,2]", { limit }).records).toEqual([{ value: "1" }, { value: "2" }]);
    expect(normalizeJson('{"a":{"b":[{"c":1}]}}', { limit, recordPath: "a.b.0" }).records).toEqual([{ c: "1" }]);
    expect(() => normalizeJson('{"a":1}', { limit, recordPath: "constructor" })).toThrow(/does not exist/);
    expect(({} as Record<string, unknown>).polluted).toBeUndefined();
    canonicalJson(normalizeJson('{"__proto__":{"polluted":1}}', { limit }));
    expect(({} as Record<string, unknown>).polluted).toBeUndefined();
  });
  it("rejects bad, huge and deeply nested input", () => {
    for (const bad of ["{", "[1e999999]", "[".repeat(100_000) + "]".repeat(100_000)])
      expect(() => normalizeJson(bad, { limit })).toThrow(/Invalid JSON/);
  });
});

describe("xml", () => {
  it("finds repeated records and keeps attributes", () => {
    const out = normalizeXml('<?xml version="1.0"?><r><h>x</h><row id="007"><v>1.10</v><t>A &amp; B</t></row><row id="008"><v>2</v><t/></row></r>', { limit });
    expect(out.recordPath).toBe("r.row");
    expect(out.records).toEqual([{ v: "1.1", t: "A & B", id: "007" }, { v: "2", t: null, id: "008" }]);
  });
  it("refuses DTDs and malformed documents", () => {
    expect(() => normalizeXml('<!DOCTYPE a [<!ENTITY x SYSTEM "file:///etc/passwd">]><a>&x;</a>', { limit })).toThrow(/not accepted/);
    expect(() => normalizeXml("<a><b></a>", { limit })).toThrow(/Invalid XML/);
  });
});

describe("feeds", () => {
  it("reads RSS", () => {
    const out = normalizeFeed(`<rss version="2.0"><channel><title>News</title><link>https://e.com</link><description>d</description>
      <item><title>One</title><link>https://e.com/1</link><guid isPermaLink="false">g1</guid><pubDate>Fri, 02 Jan 2026 10:00:00 GMT</pubDate>
      <description><![CDATA[<p>Hello <b>there</b></p><script>x()</script>]]></description><category>a</category><category>b</category></item>
      <item><title>Two</title><pubDate>2026-01-03T10:00:00</pubDate></item></channel></rss>`, { limit });
    expect(out).toMatchObject({ standard: "rss", title: "News", updatedAt: "2026-01-02T10:00:00.000Z", itemCount: 2 });
    expect(out.items[0]).toEqual({ id: "g1", title: "One", link: "https://e.com/1", summary: "Hello there", author: null, publishedAt: "2026-01-02T10:00:00.000Z", categories: ["a", "b"] });
    expect(out.items[1]?.publishedAt).toBeNull();
  });
  it("reads Atom", () => {
    const out = normalizeFeed(`<feed xmlns="http://www.w3.org/2005/Atom"><title>F</title><link rel="self" href="https://e.com/f"/><link href="https://e.com"/>
      <updated>2026-01-02T10:00:00Z</updated><entry><id>u:1</id><title type="html">T</title><link href="https://e.com/1"/>
      <author><name>Ann</name></author><published>2026-01-01T00:00:00Z</published><category term="x"/></entry></feed>`, { limit });
    expect(out).toMatchObject({ standard: "atom", link: "https://e.com", items: [{ id: "u:1", author: "Ann", link: "https://e.com/1", categories: ["x"] }] });
  });
  it("rejects other XML", () => expect(() => normalizeFeed("<a/>", { limit })).toThrow(/neither/));
});

describe("sec edgar", () => {
  const submissions = JSON.stringify({ cik: "0000320193", name: "Apple Inc.", tickers: ["AAPL"], filings: { recent: {
    accessionNumber: ["0000320193-26-000001", "0000320193-25-000002"], form: ["8-K", "10-K"], filingDate: ["2026-01-02", "2025-10-31"], reportDate: ["", "2025-09-27"],
    acceptanceDateTime: ["2026-01-02T21:30:00.000Z", "2025-10-31T10:00:00.000Z"], primaryDocument: ["a.htm", "b.htm"], primaryDocDescription: ["8-K", "10-K"], items: ["2.02,9.01", ""] } } });
  it("turns the column-oriented filings table into records", () => {
    const out = normalizeEdgar(submissions, { form: "10-k", limit });
    expect(out).toMatchObject({ company: { cik: "0000320193", name: "Apple Inc." }, matchedCount: 1, observedAt: "2026-01-02T21:30:00.000Z" });
    expect(out.filings).toMatchObject([{ form: "10-K", items: [], url: "https://www.sec.gov/Archives/edgar/data/320193/000032019325000002/b.htm" }]);
  });
  it("extracts company facts, newest first", () => {
    const facts = '{"cik":320193,"entityName":"Apple Inc.","facts":{"us-gaap":{"Assets":{"label":"Assets","units":{"USD":[{"end":"2024-09-28","val":364980000000,"fy":2024,"fp":"FY","form":"10-K","filed":"2024-11-01","accn":"a"},{"end":"2025-09-27","val":359241000000,"fy":2025,"fp":"FY","form":"10-K","filed":"2025-10-31","accn":"b"}]}}}}}';
    expect(normalizeEdgar(facts, { concept: "Assets", limit: 1 }).facts).toMatchObject([{ value: "359241000000", unit: "USD", fiscalYear: "2025" }]);
    expect(() => normalizeEdgar(facts, { concept: "us-gaap/Nope", limit })).toThrow(/No facts/);
    expect(() => normalizeEdgar(facts, { limit })).toThrow(/concept/);
  });
  it("rejects unrelated JSON", () => expect(() => normalizeEdgar("[]", { limit })).toThrow(/neither/));
});

describe("normalize()", () => {
  const config = { http: DEFAULT_HTTP, secUserAgent: null, parse: async (text: string, options: DocumentOptions) => JSON.parse(parseToJson(text, options)) as ParsedDocument };
  it("validates source combinations", () => {
    expect(normalizeInput.safeParse({ format: "json" }).success).toBe(false);
    expect(normalizeInput.safeParse({ format: "json", content: "1", url: "https://e.com" }).success).toBe(false);
    expect(normalizeInput.safeParse({ format: "csv", content: "a", cik: "1" }).success).toBe(false);
    expect(normalizeInput.safeParse({ format: "sec-edgar", ticker: "AAPL" }).success).toBe(true);
  });
  it("replaces inline content with its hash in the signed request", async () => {
    const out = await normalize(normalizeInput.parse({ format: "json", content: "[1]" }), config);
    expect(out.request).toMatchObject({ format: "json", contentHash: out.sources[0]?.contentHash });
    expect(out.request).not.toHaveProperty("content");
    expect(out.sources).toMatchObject([{ type: "inline", role: "data", observedAt: null }]);
    expect(buildPayload("/v1/normalize", out)).toMatchObject({ sourceType: "inline", observedAt: null, isStale: true });
  });
  it("does not let quotes, comments or CDATA hide a document type", () => {
    const run = (content: string) => normalizeXml(content, { limit: 10 });
    expect(() => run('<a b="<!--"><!DOCTYPE x [<!ENTITY y "z">]><c d="-->"/></a>')).toThrow(/not accepted/);
    expect(run('<a b=">" c="<!--"><!-- <!DOCTYPE x> --><d><![CDATA[<!DOCTYPE x>]]></d></a>').records[0]).toMatchObject({ a: { d: "<!DOCTYPE x>" } });
    expect(() => run(`${"<a>".repeat(65)}${"</a>".repeat(65)}`)).toThrow(/nesting/);
  });
  it("removes scripts and tags from feed text, and keeps text that only looks like them", () => {
    const summary = (html: string) => (normalizeFeed(`<rss><channel><title>x</title><item><description><![CDATA[${html}]]></description></item></channel></rss>`, { limit: 1 }).items[0]?.summary);
    expect(summary("a<script>if (1 < 2) {}</script>b<STYLE x>p{}</style>c <b>d</b>")).toBe("a b c d");
    expect(summary("1 < 2 and <script>never closed <style>s</style> end")).toBe("1 never closed end");
    expect(summary("3 > 2 < 4")).toBe("3 > 2 < 4");
  });
  it("refuses an answer far larger than its document, whatever is repeated in it", () => {
    const long = "k".repeat(500_000);
    const filings = { recent: { accessionNumber: Array.from({ length: 1000 }, (_, i) => `a${i}`) } };
    const cases: [string, DocumentOptions["format"], string?][] = [
      [`${long}\n${"1\n".repeat(999)}`, "csv"], [JSON.stringify({ cik: long, filings }), "sec-edgar"],
      [JSON.stringify({ facts: { t: { x: { units: { [long]: Array.from({ length: 1000 }, () => ({ val: "1" })) } } } } }), "sec-edgar", "t/x"],
    ];
    for (const [text, format, concept] of cases) expect(() => parseToJson(text, { format, concept, limit: 1000 })).toThrow(/exceed 2 MB/);
  });
  it("reports a missing SEC identity instead of guessing", async () => {
    await expect(normalize(normalizeInput.parse({ format: "sec-edgar", cik: "320193" }), config)).rejects.toMatchObject({ code: "SOURCE_NOT_CONFIGURED" });
  });
  it("refuses a feed of the wrong kind", async () => {
    const content = "<rss><channel><title>x</title></channel></rss>";
    await expect(normalize(normalizeInput.parse({ format: "atom", content }), config)).rejects.toMatchObject({ code: "PARSE_FAILED" });
  });
  it("blocks requests to internal hosts, including through DNS", async () => {
    for (const url of ["http://example.com", "https://127.0.0.1", "https://[::1]", "https://[::ffff:10.0.0.1]", "https://169.254.169.254/latest", "https://localhost", "https://a.internal", "https://u:p@example.com", "https://example.com:8443", "https://2130706433"])
      expect(() => assertPublicHttpsUrl(url), url).toThrow();
    expect(assertPublicHttpsUrl("https://example.com/a").hostname).toBe("example.com");
    for (const ip of ["10.1.1.1", "172.31.0.1", "100.64.0.1", "fd00::1", "fe80::1", "64:ff9b::a00:1", "2002:a00:1::"]) expect(isPublicAddress(ip), ip).toBe(false);
    for (const ip of ["8.8.8.8", "2606:4700::1111"]) expect(isPublicAddress(ip), ip).toBe(true);
  });
});
