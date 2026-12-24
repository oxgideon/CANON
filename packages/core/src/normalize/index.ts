import { keccak256, stringToHex } from "viem";
import { z } from "zod";
import type { HandlerResult, Source, Warning } from "../envelope.js";
import { CanonError } from "../errors.js";
import { type FetchedDocument, type HttpOptions, fetchDocument } from "../http.js";
import { normalizeEdgar, padCik } from "./edgar.js";
import { type TableData, normalizeCsv, normalizeFeed, normalizeJson, normalizeXml, parseJsonExact } from "./parsers.js";

export const normalizeInput = z
  .strictObject({
    format: z.enum(["json", "csv", "xml", "rss", "atom", "sec-edgar"]).describe("Format of the source document"),
    content: z.string().min(1).max(1_000_000).optional().describe("The raw document"),
    url: z.string().max(2048).optional().describe("Public https URL to retrieve the document from"),
    cik: z.string().regex(/^\d{1,10}$/).optional().describe("SEC CIK number (sec-edgar)"),
    ticker: z.string().regex(/^[A-Za-z][A-Za-z.-]{0,9}$/).optional().describe("US ticker to look up at the SEC (sec-edgar)"),
    form: z.string().max(20).optional().describe('Only this form type, for example "10-K" (sec-edgar)'),
    concept: z.string().regex(/^[\w-]+(\/\w+)?$/).max(200).optional()
      .describe('XBRL concept, for example "us-gaap/Assets"; returns reported facts instead of filings (sec-edgar)'),
    recordPath: z.string().max(300).optional().describe("Dotted path to the records (json, xml)"),
    delimiter: z.enum([",", ";", "\t", "|"]).optional().describe("Column separator (csv)"),
    limit: z.int().min(1).max(1000).default(100).describe("Most records to return"),
    maxAgeSeconds: z.int().min(1).max(31_536_000).default(86_400).describe("Older source data is marked stale"),
  })
  .superRefine((input, ctx) => {
    const edgar = input.format === "sec-edgar";
    const given = [input.content, input.url, input.cik, input.ticker].filter((v) => v !== undefined).length;
    if (given !== 1)
      ctx.addIssue({ code: "custom", message: `Provide exactly one of content, url${edgar ? ", cik or ticker" : ""}` });
    if (!edgar)
      for (const key of ["cik", "ticker", "form", "concept"] as const)
        if (input[key] !== undefined) ctx.addIssue({ code: "custom", path: [key], message: "Only valid for sec-edgar" });
  });
export type NormalizeInput = z.infer<typeof normalizeInput>;

export interface NormalizeConfig {
  http: HttpOptions;
  /** The SEC refuses automated requests that do not identify a contact. */
  secUserAgent: string | null;
}

export async function normalize(input: NormalizeInput, config: NormalizeConfig): Promise<HandlerResult> {
  const sources: Source[] = [];
  const document = await load(input, config, sources);
  sources.push(document.source);

  const { limit, recordPath, delimiter, form, concept } = input;
  let data: Record<string, unknown>;
  let warnings: Warning[] = [];
  const checks = ["document_parsed"];
  const table = ({ warnings: found, ...rest }: TableData) => {
    warnings = found;
    checks.push("columns_have_one_type");
    return rest;
  };
  let observedAt: string | null = document.source.observedAt;
  switch (input.format) {
    case "json":
      data = table(normalizeJson(document.text, { recordPath, limit }));
      break;
    case "csv":
      data = table(normalizeCsv(document.text, { delimiter, limit }));
      break;
    case "xml":
      data = table(normalizeXml(document.text, { recordPath, limit }));
      break;
    case "rss":
    case "atom": {
      const feed = normalizeFeed(document.text, { limit });
      if (feed.standard !== input.format)
        throw new CanonError("PARSE_FAILED", `Document is ${feed.standard}, not ${input.format}`);
      data = { ...feed };
      checks.push("feed_kind_matches");
      observedAt = feed.updatedAt ?? observedAt;
      break;
    }
    case "sec-edgar": {
      const { observedAt: filedAt, ...rest } = normalizeEdgar(document.text, { form, concept, limit });
      data = rest;
      checks.push("edgar_document");
      // For a live download the question is how current SEC's file is, not how recently the company filed.
      observedAt = document.source.type === "web" ? document.source.fetchedAt : filedAt;
      break;
    }
  }
  document.source.observedAt = observedAt;

  const { content, ...echoed } = input;
  return {
    // The signed request carries the hash of an inline document rather than the document itself.
    request: { ...echoed, ...(content === undefined ? {} : { contentHash: document.source.contentHash }) },
    data: { format: input.format, ...data },
    sources,
    checks,
    warnings,
  };
}

async function load(input: NormalizeInput, config: NormalizeConfig, sources: Source[]): Promise<FetchedDocument> {
  const { maxAgeSeconds } = input;
  if (input.content !== undefined)
    return {
      text: input.content,
      source: {
        name: "inline",
        type: "inline",
        role: "data",
        locator: null,
        fetchedAt: new Date().toISOString(),
        observedAt: null,
        maxAgeSeconds: input.maxAgeSeconds,
        latencyMs: 0,
        blockNumber: null,
        contentHash: keccak256(stringToHex(input.content)),
      },
    };
  if (input.format !== "sec-edgar") return fetchDocument(input.url as string, config.http, { maxAgeSeconds });

  if (!config.secUserAgent)
    throw new CanonError(
      "SOURCE_NOT_CONFIGURED",
      "SEC EDGAR retrieval needs SEC_USER_AGENT (a name and contact email, required by the SEC). Inline content still works.",
    );
  // companyfacts files for large filers run to several megabytes.
  const http = { ...config.http, maxBytes: Math.max(config.http.maxBytes, 30_000_000) };
  const headers = { "user-agent": config.secUserAgent };
  if (input.url !== undefined) {
    if (!/(^|\.)sec\.gov$/.test(new URL(input.url, "https://invalid").hostname))
      throw new CanonError("URL_NOT_ALLOWED", "sec-edgar URLs must be on sec.gov");
    return fetchDocument(input.url, http, { name: "SEC EDGAR", headers, maxAgeSeconds });
  }
  let cik = input.cik;
  if (!cik) {
    const directory = await fetchDocument("https://www.sec.gov/files/company_tickers.json", http, { name: "SEC ticker directory", role: "lookup", headers, maxAgeSeconds });
    const ticker = (input.ticker as string).toUpperCase().replace(".", "-");
    const match = Object.values(parseJsonExact(directory.text) as Record<string, { cik_str: string; ticker: string }>).find(
      (entry) => entry.ticker === ticker,
    );
    if (!match) throw new CanonError("NOT_FOUND", `The SEC lists no company with ticker ${ticker}`);
    cik = match.cik_str;
    sources.push(directory.source);
  }
  const path = input.concept ? `api/xbrl/companyfacts/CIK${padCik(cik)}.json` : `submissions/CIK${padCik(cik)}.json`;
  return fetchDocument(`https://data.sec.gov/${path}`, http, { name: "SEC EDGAR", headers, maxAgeSeconds });
}
