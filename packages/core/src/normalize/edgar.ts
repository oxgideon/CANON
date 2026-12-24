import { CanonError } from "../errors.js";
import type { Cell } from "./cells.js";
import { parseFailure, parseJsonExact } from "./parsers.js";

type Json = Record<string, Cell>;
const object = (value: Cell | undefined): Json | null =>
  typeof value === "object" && value !== null && !Array.isArray(value) ? value : null;
const text = (value: Cell | undefined): string | null => (typeof value === "string" && value.trim() ? value.trim() : null);

export const padCik = (cik: string): string => cik.padStart(10, "0");

export interface EdgarOptions {
  form?: string;
  concept?: string;
  limit: number;
}

/** Handles the two JSON documents served by data.sec.gov: submissions and companyfacts. */
export function normalizeEdgar(content: string, options: EdgarOptions): Record<string, unknown> & { observedAt: string | null } {
  const root = object(parseJsonExact(content));
  if (root && object(root.filings)) return submissions(root, options);
  if (root && object(root.facts)) return companyFacts(root, options);
  throw parseFailure("Document is neither an EDGAR submissions nor a companyfacts file");
}

function submissions(root: Json, { form, limit }: EdgarOptions) {
  const recent = object(object(root.filings)?.recent);
  const column = (name: string): Cell[] => (Array.isArray(recent?.[name]) ? recent[name] : []);
  const accessions = column("accessionNumber");
  const cik = text(root.cik)?.replace(/^0+/, "");
  if (!recent || !cik) throw parseFailure("EDGAR submissions file has no recent filings table");
  const [forms, filed, reported, accepted, documents, descriptions, items] = [
    "form", "filingDate", "reportDate", "acceptanceDateTime", "primaryDocument", "primaryDocDescription", "items",
  ].map(column) as [Cell[], Cell[], Cell[], Cell[], Cell[], Cell[], Cell[]];

  const matching = accessions.flatMap((accession, i) => {
    const number = text(accession);
    if (!number || (form && text(forms[i])?.toUpperCase() !== form.toUpperCase())) return [];
    const document = text(documents[i]);
    return [{
      accessionNumber: number,
      form: text(forms[i]),
      filingDate: text(filed[i]),
      reportDate: text(reported[i]),
      acceptedAt: text(accepted[i]),
      items: text(items[i])?.split(",") ?? [],
      description: text(descriptions[i]),
      url: `https://www.sec.gov/Archives/edgar/data/${cik}/${number.replaceAll("-", "")}/${document ?? `${number}-index.htm`}`,
    }];
  });
  // The latest filing overall dates the document, whatever filter applies.
  const newest = accepted.map(text).filter((t) => t !== null).sort().at(-1);
  const time = newest ? new Date(newest) : null;
  return {
    document: "submissions",
    company: {
      cik: padCik(cik),
      name: text(root.name),
      tickers: Array.isArray(root.tickers) ? root.tickers : [],
      exchanges: Array.isArray(root.exchanges) ? root.exchanges : [],
      sic: text(root.sic),
      sicDescription: text(root.sicDescription),
      fiscalYearEnd: text(root.fiscalYearEnd),
      stateOfIncorporation: text(root.stateOfIncorporation),
    },
    matchedCount: matching.length,
    returnedCount: Math.min(matching.length, limit),
    filings: matching.slice(0, limit),
    observedAt: time && !Number.isNaN(time.getTime()) ? time.toISOString() : null,
  };
}

function companyFacts(root: Json, { concept, form, limit }: EdgarOptions) {
  if (!concept) throw new CanonError("INVALID_REQUEST", 'companyfacts needs a "concept", for example "us-gaap/Assets"');
  const [taxonomy = "", tag = ""] = concept.includes("/") ? concept.split("/") : ["us-gaap", concept];
  const fact = object(object(object(root.facts)?.[taxonomy])?.[tag]);
  const units = object(fact?.units);
  if (!fact || !units) throw new CanonError("NOT_FOUND", `No facts reported for ${taxonomy}/${tag}`);
  const all = Object.entries(units).flatMap(([unit, entries]) =>
    (Array.isArray(entries) ? entries : []).flatMap((entry) => {
      const e = object(entry);
      if (!e || (form && text(e.form)?.toUpperCase() !== form.toUpperCase())) return [];
      return [{
        value: text(e.val), unit, start: text(e.start), end: text(e.end), fiscalYear: text(e.fy), fiscalPeriod: text(e.fp),
        form: text(e.form), filed: text(e.filed), accessionNumber: text(e.accn),
      }];
    }),
  );
  all.sort((a, b) => `${b.end}${b.filed}`.localeCompare(`${a.end}${a.filed}`));
  const newest = all.map((f) => f.filed).filter((f) => f !== null).sort().at(-1);
  return {
    document: "companyfacts",
    company: { cik: padCik(text(root.cik) ?? ""), name: text(root.entityName) },
    concept: { taxonomy, tag, label: text(fact.label), description: text(fact.description) },
    matchedCount: all.length,
    returnedCount: Math.min(all.length, limit),
    facts: all.slice(0, limit),
    observedAt: newest ? `${newest}T00:00:00.000Z` : null,
  };
}
