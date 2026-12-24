import { exactDecimal } from "../decimal.js";
import type { Warning } from "../envelope.js";

export type FieldType = "decimal" | "boolean" | "date" | "timestamp" | "string" | "nested" | "empty";

export interface Field {
  name: string;
  originalName: string;
  type: FieldType;
  /** Unit stripped from the values: an ISO 4217 code or "percent". */
  unit: string | null;
  /** Largest number of decimal places, for building scaled integers. */
  scale: number | null;
  nullCount: number;
}

export type Cell = string | boolean | null | Cell[] | { [key: string]: Cell };

const NULLS = new Set(["", "-", "--", "n/a", "na", "null", "none", "nan", "nil", "#n/a"]);
const CURRENCY: Record<string, string> = { $: "USD", "€": "EUR", "£": "GBP" };

export function parseTimestamp(text: string): { type: "date" | "timestamp"; value: string } | null {
  const match = /^(\d{4})-(\d\d)-(\d\d)(?:[T ]\d\d:\d\d(?::\d\d(?:\.\d+)?)?\s?(?:Z|[+-]\d\d:?\d\d))?$/i.exec(text);
  if (!match) return null;
  const day = `${match[1]}-${match[2]}-${match[3]}`;
  // Date accepts "2024-02-31" and rolls it over, so check that the day survives a round trip.
  const parsedDay = new Date(`${day}T00:00:00Z`);
  if (Number.isNaN(parsedDay.getTime()) || parsedDay.toISOString().slice(0, 10) !== day) return null;
  if (text.length === 10) return { type: "date", value: day };
  const instant = new Date(text.replace(" ", "T").replace(/\s/g, "").replace(/([+-]\d\d)(\d\d)$/, "$1:$2"));
  return Number.isNaN(instant.getTime()) ? null : { type: "timestamp", value: instant.toISOString() };
}

export function parseNumber(text: string): { value: string; unit: string | null } | null {
  let body = text;
  let negative = false;
  const parenthesized = /^\((.+)\)$/.exec(body);
  if (parenthesized) [body, negative] = [(parenthesized[1] as string).trim(), true];
  const signed = /^([+-])\s?(.+)$/.exec(body);
  if (signed) {
    if (negative) return null;
    [body, negative] = [signed[2] as string, signed[1] === "-"];
  }
  let unit = CURRENCY[body[0] ?? ""] ?? null;
  if (unit) body = body.slice(1).trim();
  if (body.endsWith("%")) {
    if (unit) return null;
    [body, unit] = [body.slice(0, -1).trim(), "percent"];
  }
  if (/^\d{1,3}(,\d{3})+(\.\d+)?$/.test(body)) body = body.replaceAll(",", "");
  // A leading zero marks an identifier such as a CIK or ZIP code, not a quantity.
  if (!/^(0|[1-9]\d*)?(\.\d+)?([eE][+-]?\d+)?$/.test(body) || !/^[\d.]/.test(body)) return null;
  const value = exactDecimal(body.startsWith(".") ? `0${body}` : body);
  if (value === null) return null;
  return { value: negative && value !== "0" ? `-${value}` : value, unit };
}

function fieldName(original: string, index: number, used: Set<string>): string {
  const base =
    original
      .normalize("NFKC")
      .replace(/([a-z\d])([A-Z])/g, "$1_$2")
      .replace(/[^\p{L}\p{N}]+/gu, "_")
      .replace(/^_+|_+$/g, "")
      .toLowerCase() || `column_${index + 1}`;
  let name = base;
  for (let n = 2; used.has(name); n++) name = `${base}_${n}`;
  used.add(name);
  return name;
}

/**
 * Gives a table one type per column. A column is converted only if every value agrees; otherwise its text
 * is left as it was and a warning is added, because guessing would alter data that is about to be signed.
 */
export function normalizeTable(
  columns: string[],
  rows: Cell[][],
): { fields: Field[]; records: Record<string, Cell>[]; warnings: Warning[] } {
  const used = new Set<string>();
  const warnings: Warning[] = [];
  const warn = (code: string, field: string, problem: string) => warnings.push({ code, field, message: `Column "${field}" ${problem}, so its values were left as text` });
  const converted: Cell[][] = [];
  const fields = columns.map((originalName, index): Field => {
    const name = fieldName(originalName, index, used);
    const cells = rows.map((row): Cell => {
      const cell = row[index] ?? null;
      if (typeof cell !== "string") return cell;
      const text = cell.trim();
      return NULLS.has(text.toLowerCase()) ? null : text;
    });
    const present = cells.filter((cell) => cell !== null);
    const field: Field = { name, originalName, type: "string", unit: null, scale: null, nullCount: cells.length - present.length };
    converted.push(cells);
    if (present.length === 0) return { ...field, type: "empty" };
    if (present.some((cell) => typeof cell === "object")) return { ...field, type: "nested" };

    const texts = present.map(String);
    if (texts.every((text) => /^(true|false)$/i.test(text))) {
      converted[index] = cells.map((cell) => (cell === null ? null : String(cell).toLowerCase() === "true"));
      return { ...field, type: "boolean" };
    }
    // Mixed text and booleans still have to be a single type.
    const asText = cells.map((cell) => (cell === null ? null : String(cell)));
    converted[index] = asText;

    const numbers = asText.map((cell) => (cell === null ? null : parseNumber(cell)));
    const parsed = numbers.filter((n) => n !== null);
    if (parsed.length === present.length) {
      const units = new Set(parsed.map((n) => n.unit));
      if (units.size === 1) {
        converted[index] = numbers.map((n) => n?.value ?? null);
        const scale = parsed.reduce((max, n) => Math.max(max, n.value.split(".")[1]?.length ?? 0), 0);
        return { ...field, type: "decimal", unit: parsed[0]?.unit ?? null, scale };
      }
      warn("mixed_units", name, "mixes units");
      return field;
    }
    const times = asText.map((cell) => (cell === null ? null : parseTimestamp(cell)));
    const types = new Set(times.filter((t) => t !== null).map((t) => t.type));
    if (times.filter((t) => t !== null).length === present.length && types.size === 1) {
      converted[index] = times.map((t) => t?.value ?? null);
      return { ...field, type: types.has("date") ? "date" : "timestamp" };
    }
    if (texts.every((text) => /^\d{1,2}[/.-]\d{1,2}[/.-]\d{2,4}$/.test(text)))
      warn("ambiguous_dates", name, "has dates in an ambiguous day/month order");
    else if (parsed.length * 2 > present.length)
      warn("mostly_numeric", name, "is mostly numeric but not entirely");
    return field;
  });
  const records = rows.map((_, row) =>
    Object.fromEntries(fields.map((field, column) => [field.name, converted[column]?.[row] ?? null])),
  );
  return { records, fields, warnings };
}
