import { parse as parseCsvText } from "csv-parse/sync";
import { XMLParser, XMLValidator } from "fast-xml-parser";
import { exactDecimal } from "../decimal.js";
import type { Warning } from "../envelope.js";
import { CanonError } from "../errors.js";
import { type Cell, type Field, normalizeTable } from "./cells.js";

export interface TableData {
  recordPath: string | null;
  recordCount: number;
  returnedCount: number;
  fields: Field[];
  records: Record<string, Cell>[];
  warnings: Warning[];
}

export const parseFailure = (what: string, cause?: unknown) =>
  new CanonError("PARSE_FAILED", cause instanceof Error ? `${what}: ${cause.message.slice(0, 200)}` : what, { cause });

/** JSON.parse that turns each number into an exact decimal string, taken from the source text. */
export function parseJsonExact(text: string): Cell {
  const reviver = (_key: string, value: unknown, context?: { source: string }) => {
    if (typeof value !== "number") return value;
    const exact = context && exactDecimal(context.source);
    if (!exact) throw new SyntaxError(`number out of supported range: ${context?.source.slice(0, 40)}`);
    return exact;
  };
  try {
    // The reviver recurses, so very deep input would overflow the stack before any later depth check.
    let depth = 0;
    let inString = false;
    for (let i = 0; i < text.length; i++) {
      const c = text[i];
      if (inString) {
        if (c === "\\") i++;
        else if (c === '"') inString = false;
      } else if (c === '"') inString = true;
      else if ((c === "[" || c === "{") && ++depth > 64) throw new SyntaxError("nesting exceeds 64 levels");
      else if (c === "]" || c === "}") depth--;
    }
    return JSON.parse(text, reviver as (key: string, value: unknown) => unknown) as Cell;
  } catch (error) {
    throw parseFailure("Invalid JSON", error);
  }
}

const isObject = (value: unknown): value is Record<string, Cell> =>
  typeof value === "object" && value !== null && !Array.isArray(value);

/** Every column costs work for every row. */
const MAX_FIELDS = 500;

function toTable(items: Cell[], recordPath: string | null, limit: number): TableData {
  const rows = items.slice(0, limit);
  const objects = rows.map((item) => (isObject(item) ? item : { value: item }));
  const columns = [...new Set(objects.flatMap((row) => Object.keys(row)))];
  if (columns.length > MAX_FIELDS) throw parseFailure(`More than ${MAX_FIELDS} distinct fields`);
  const table = normalizeTable(
    columns,
    objects.map((row) => columns.map((column) => (Object.hasOwn(row, column) ? (row[column] ?? null) : null))),
  );
  return { recordPath, recordCount: items.length, returnedCount: rows.length, ...table };
}

function atPath(root: Cell, path: string): Cell {
  let current: Cell = root;
  for (const key of path.split(".")) {
    if (Array.isArray(current) && /^\d+$/.test(key)) current = current[Number(key)] ?? null;
    else if (isObject(current) && Object.hasOwn(current, key)) current = current[key] ?? null;
    else throw new CanonError("INVALID_REQUEST", `recordPath "${path}" does not exist in the document`);
  }
  return current;
}

/** The longest array of objects, breadth first, so typical `{data: [...]}` wrappers need no configuration. */
function findRecords(root: Cell): { path: string; items: Cell[] } | null {
  let best: { path: string; items: Cell[] } | null = null;
  let level: [string, Cell][] = [["", root]];
  for (let depth = 0; depth < 6 && !best; depth++) {
    const next: [string, Cell][] = [];
    for (const [path, value] of level) {
      if (!isObject(value)) continue;
      for (const [key, child] of Object.entries(value)) {
        const childPath = path ? `${path}.${key}` : key;
        if (Array.isArray(child) && child.some(isObject)) {
          if (!best || child.length > best.items.length) best = { path: childPath, items: child };
        } else next.push([childPath, child]);
      }
    }
    level = next;
  }
  return best;
}

function selectRecords(root: Cell, recordPath: string | undefined, limit: number): TableData {
  if (recordPath) {
    const selected = atPath(root, recordPath);
    return toTable(Array.isArray(selected) ? selected : [selected], recordPath, limit);
  }
  if (Array.isArray(root)) return toTable(root, null, limit);
  const found = findRecords(root);
  return found ? toTable(found.items, found.path, limit) : toTable([root], null, limit);
}

export function normalizeJson(text: string, options: { recordPath?: string; limit: number }): TableData {
  return selectRecords(parseJsonExact(text), options.recordPath, options.limit);
}

export function normalizeCsv(text: string, options: { delimiter?: string; limit: number }): TableData {
  const firstLine = text.slice(0, 10_000).split(/\r?\n/, 1)[0] ?? "";
  const delimiter =
    options.delimiter ??
    [",", "\t", ";", "|"].reduce((a, b) => (firstLine.split(b).length > firstLine.split(a).length ? b : a));
  let rows: string[][];
  try {
    rows = parseCsvText(text, { delimiter, bom: true, skip_empty_lines: true, relax_column_count: false }) as string[][];
  } catch (error) {
    throw parseFailure("Invalid CSV", error);
  }
  const header = rows.shift();
  if (!header) throw parseFailure("CSV has no header row");
  if (header.length > MAX_FIELDS) throw parseFailure(`More than ${MAX_FIELDS} columns`);
  const returned = rows.slice(0, options.limit);
  return { recordPath: null, recordCount: rows.length, returnedCount: returned.length, ...normalizeTable(header, returned) };
}

const xml = new XMLParser({
  ignoreAttributes: false,
  attributeNamePrefix: "@",
  textNodeName: "#text",
  // Text stays text here. Typing happens per column, where a leading zero or trailing decimal is preserved.
  parseTagValue: false,
  parseAttributeValue: false,
  htmlEntities: true,
  ignoreDeclaration: true,
  ignorePiTags: true,
});

/** Reads the document once, front to back, to refuse what the parser should not be given. */
function screenXml(text: string): void {
  let depth = 0;
  const after = (end: string, from: number) => {
    const at = text.indexOf(end, from);
    if (at < 0) throw parseFailure(`Invalid XML: "${end}" is missing`);
    return at + end.length;
  };
  for (let i = text.indexOf("<"); i >= 0; i = text.indexOf("<", i)) {
    if (text.startsWith("<!--", i)) i = after("-->", i + 4);
    else if (text.startsWith("<![CDATA[", i)) i = after("]]>", i + 9);
    else if (text.startsWith("<?", i)) i = after("?>", i + 2);
    // Entities can only be declared in a DTD, so refusing one rules out expansion and external-entity attacks.
    else if (text.startsWith("<!", i)) throw parseFailure("XML document type declarations are not accepted");
    else {
      const start = i;
      // A quoted attribute can contain ">".
      for (let quote = ""; ++i < text.length; ) {
        const c = text[i] as string;
        if (quote) quote = c === quote ? "" : quote;
        else if (c === '"' || c === "'") quote = c;
        else if (c === ">") break;
      }
      if (text[start + 1] === "/") depth--;
      else if (text[i - 1] !== "/" && ++depth > 64) throw parseFailure("Invalid XML: nesting exceeds 64 levels");
    }
  }
}

export function parseXml(text: string): Record<string, Cell> {
  const body = text.replace(/^\uFEFF/, "").trimStart();
  screenXml(body);
  const check = XMLValidator.validate(body);
  if (check !== true) throw parseFailure(`Invalid XML at line ${check.err.line}: ${check.err.msg}`);
  try {
    return xml.parse(body) as Record<string, Cell>;
  } catch (error) {
    throw parseFailure("Invalid XML", error);
  }
}

export function normalizeXml(text: string, options: { recordPath?: string; limit: number }): TableData {
  return selectRecords(parseXml(text), options.recordPath, options.limit);
}

export interface FeedItem extends Record<string, Cell> {
  id: string | null;
  title: string | null;
  link: string | null;
  summary: string | null;
  author: string | null;
  publishedAt: string | null;
  categories: string[];
}

const list = (value: Cell | undefined): Cell[] => (value === undefined || value === null ? [] : Array.isArray(value) ? value : [value]);

function textOf(value: Cell | undefined): string | null {
  const first = list(value)[0];
  const raw = isObject(first) ? (first["#text"] ?? null) : (first ?? null);
  return typeof raw === "string" && raw.trim() ? raw.trim() : null;
}

/** Cuts out scripts and styles, contents included, in one pass. One that is never closed is left for tag removal. */
function withoutScripts(html: string): string {
  const tags = [...html.matchAll(/<(script|style)\b|<\/(script|style)>/gi)].map((m) => ({ opens: m[1]?.toLowerCase(), closes: m[2]?.toLowerCase(), start: m.index, end: m.index + m[0].length }));
  const lastClose = new Map(tags.map((tag) => [tag.closes, tag.start]));
  let [kept, from, open] = ["", 0, undefined as string | undefined];
  for (const { opens, closes, start, end } of tags) {
    if (open && closes === open) [kept, from, open] = [`${kept} `, end, undefined];
    else if (!open && opens && (lastClose.get(opens) ?? -1) > start) [kept, open] = [kept + html.slice(from, start), opens];
  }
  return kept + html.slice(from);
}

function withoutTags(html: string): string {
  // Past the last ">" no tag can end, and searching for one from every "<" there would take quadratic time.
  const end = html.lastIndexOf(">") + 1;
  return html.slice(0, end).replace(/<[^>]*>/g, " ") + html.slice(end);
}

function plainText(value: Cell | undefined): string | null {
  const text = withoutTags(withoutScripts(textOf(value) ?? ""))
    .replace(/&nbsp;/g, " ")
    .replace(/&lt;/g, "<").replace(/&gt;/g, ">").replace(/&quot;/g, '"').replace(/&#39;/g, "'").replace(/&amp;/g, "&")
    .replace(/\s+/g, " ")
    .trim();
  return text || null;
}

function feedTime(value: Cell | undefined): string | null {
  const text = textOf(value);
  // Without a zone the instant is unknown, and Date would silently assume the server's own.
  if (!text || !/(Z|UT|UTC|GMT|[ECMP][SD]T|[+-]\d\d:?\d\d)$/i.test(text)) return null;
  const time = new Date(text);
  return Number.isNaN(time.getTime()) ? null : time.toISOString();
}

function atomLink(value: Cell | undefined): string | null {
  const links = list(value).filter(isObject);
  const link = links.find((l) => (l["@rel"] ?? "alternate") === "alternate") ?? links[0];
  return typeof link?.["@href"] === "string" ? link["@href"] : null;
}

export function normalizeFeed(text: string, options: { limit: number }) {
  const root = parseXml(text);
  let channel: Record<string, Cell>;
  let entries: Record<string, Cell>[];
  let standard: "rss" | "atom";
  if (isObject(root.feed)) {
    [standard, channel, entries] = ["atom", root.feed, list(root.feed.entry).filter(isObject)];
  } else {
    const rss = isObject(root.rss) ? root.rss : isObject(root["rdf:RDF"]) ? root["rdf:RDF"] : null;
    const found = rss && list(rss.channel)[0];
    if (!rss || !isObject(found)) throw parseFailure("Document is neither an RSS nor an Atom feed");
    [standard, channel, entries] = ["rss", found, list(found.item ?? rss.item).filter(isObject)];
  }
  const atom = standard === "atom";
  const items = entries.slice(0, options.limit).map((entry): FeedItem => {
    const link = atom ? atomLink(entry.link) : textOf(entry.link);
    const person = list(entry.author)[0];
    return {
      id: textOf(atom ? entry.id : (entry.guid ?? null)) ?? link,
      title: plainText(entry.title),
      link,
      summary: plainText(entry.summary ?? entry.description ?? entry.content ?? entry["content:encoded"]),
      author: atom && isObject(person) ? textOf(person.name) : textOf(entry.author ?? entry["dc:creator"]),
      publishedAt: feedTime(entry.published ?? entry.pubDate ?? entry["dc:date"] ?? entry.updated),
      categories: list(entry.category).flatMap((c) => {
        const label = isObject(c) && typeof c["@term"] === "string" ? c["@term"] : textOf(c);
        return label ? [label] : [];
      }),
    };
  });
  const newest = items.map((item) => item.publishedAt).filter((t) => t !== null).sort().at(-1) ?? null;
  return {
    standard,
    title: plainText(channel.title),
    link: atom ? atomLink(channel.link) : textOf(channel.link),
    description: plainText(channel.subtitle ?? channel.description),
    updatedAt: feedTime(channel.updated ?? channel.lastBuildDate ?? channel.pubDate) ?? newest,
    itemCount: entries.length,
    returnedCount: items.length,
    items,
  };
}
