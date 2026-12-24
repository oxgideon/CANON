import { DATA_SCHEMAS } from "./data.js";
import { type CanonicalPayload, type EndpointPath, type HandlerResult, SCHEMA_VERSION, assessFreshness, datedInFuture, sourceTypeOf } from "./envelope.js";

/** Omits undefined fields, which have no JSON form. */
const defined = (value: Record<string, unknown>) => Object.fromEntries(Object.entries(value).filter(([, v]) => v !== undefined));

/** Checks the data against its published schema and derives the summary fields. Throws rather than build something wrong. */
export function buildPayload(endpoint: EndpointPath, result: HandlerResult): CanonicalPayload {
  const parsed = DATA_SCHEMAS[endpoint].safeParse(result.data);
  if (!parsed.success) throw new Error(`${endpoint} produced data outside its published schema at ${parsed.error.issues[0]?.path.join(".")}: ${parsed.error.issues[0]?.message}`);
  const warnings = [...result.warnings];
  // A wrongly dated document would otherwise never go stale.
  const sources = result.sources.map((source) => {
    if (!datedInFuture(source)) return source;
    warnings.push({ code: "source_time_in_future", message: `${source.name} gave a time in the future (${source.observedAt}), which was not used`, field: null });
    return { ...source, observedAt: null };
  });
  return {
    schemaVersion: SCHEMA_VERSION,
    endpoint,
    sourceType: sourceTypeOf(sources),
    request: defined(result.request),
    sources,
    ...assessFreshness(sources),
    data: result.data,
    validation: { status: warnings.length ? "passed_with_warnings" : "passed", checks: ["data_schema", ...result.checks], warnings },
  };
}
