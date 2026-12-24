import type { Warning } from "../envelope.js";
import { CanonError } from "../errors.js";
import { normalizeEdgar } from "./edgar.js";
import { type TableData, normalizeCsv, normalizeFeed, normalizeJson, normalizeXml } from "./parsers.js";

export interface DocumentOptions {
  format: "json" | "csv" | "xml" | "rss" | "atom" | "sec-edgar";
  limit: number;
  recordPath?: string;
  delimiter?: string;
  form?: string;
  concept?: string;
}

export interface ParsedDocument {
  data: Record<string, unknown>;
  checks: string[];
  warnings: Warning[];
  /** When the document itself says it was current. */
  documentTime: string | null;
}

/** Turns a document into data. See `createParser` for the version that is safe with documents from strangers. */
export type ParseDocument = (text: string, options: DocumentOptions) => Promise<ParsedDocument>;

/** Field names are repeated in every record, so a small document can ask for an answer hundreds of times its size. */
export const MAX_OUTPUT_CHARS = 2_000_000;

const tooLarge = () => new CanonError("PAYLOAD_TOO_LARGE", `The normalized document would exceed ${MAX_OUTPUT_CHARS / 1e6} MB. Lower "limit" or send fewer fields`);

/** Adds up what a value will take as JSON, and stops at the limit. Nothing that large is ever built. */
function assertFits(value: unknown): void {
  let total = 0;
  const pending = [value];
  while (pending.length) {
    const next = pending.pop();
    total += typeof next === "string" ? next.length + 3 : 5;
    if (typeof next === "object" && next !== null)
      for (const key in next) {
        if (!Array.isArray(next)) total += key.length + 3;
        pending.push((next as Record<string, unknown>)[key]);
      }
    if (total > MAX_OUTPUT_CHARS) throw tooLarge();
  }
}

function parse(text: string, { format, limit, recordPath, delimiter, form, concept }: DocumentOptions): ParsedDocument {
  const table = ({ warnings, ...data }: TableData): ParsedDocument => ({ data, warnings, checks: ["document_parsed", "columns_have_one_type"], documentTime: null });
  switch (format) {
    case "json":
      return table(normalizeJson(text, { recordPath, limit }));
    case "csv":
      return table(normalizeCsv(text, { delimiter, limit }));
    case "xml":
      return table(normalizeXml(text, { recordPath, limit }));
    case "rss":
    case "atom": {
      const feed = normalizeFeed(text, { limit });
      if (feed.standard !== format) throw new CanonError("PARSE_FAILED", `Document is ${feed.standard}, not ${format}`);
      return { data: { ...feed }, warnings: [], checks: ["document_parsed", "feed_kind_matches"], documentTime: feed.updatedAt };
    }
    case "sec-edgar": {
      const { observedAt, ...data } = normalizeEdgar(text, { form, concept, limit });
      return { data, warnings: [], checks: ["document_parsed", "edgar_document"], documentTime: observedAt };
    }
  }
}

/** The result as JSON text, which is how it leaves the worker. */
export function parseToJson(text: string, options: DocumentOptions): string {
  const parsed = parse(text, options);
  assertFits(parsed);
  const json = JSON.stringify(parsed);
  // Escapes can make text longer than it looked.
  if (json.length > MAX_OUTPUT_CHARS * 1.5) throw tooLarge();
  return json;
}
