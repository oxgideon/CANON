import canonicalize from "canonicalize";

/**
 * Checks a value has exactly one RFC 8785 form that any language reproduces. RFC 8785 allows floats, but
 * CANON does not: fractions and large numbers must be decimal strings, so no consumer can lose precision.
 */
function assertCanonical(value: unknown, path: string, depth: number): void {
  if (depth > 100) throw new TypeError(`${path}: nesting exceeds 100 levels`);
  switch (typeof value) {
    case "boolean":
      return;
    case "string":
      // A lone surrogate has no UTF-8 encoding, so the hash would be ambiguous.
      if (/[\uD800-\uDBFF](?![\uDC00-\uDFFF])|(?<![\uD800-\uDBFF])[\uDC00-\uDFFF]/.test(value))
        throw new TypeError(`${path}: string is not well-formed Unicode`);
      return;
    case "number":
      if (!Number.isSafeInteger(value) || Object.is(value, -0))
        throw new TypeError(`${path}: numbers must be safe integers; use a decimal string`);
      return;
    case "object":
      if (value === null) return;
      if (Array.isArray(value)) {
        // Index loop: forEach would skip holes in sparse arrays.
        for (let i = 0; i < value.length; i++) assertCanonical(value[i], `${path}[${i}]`, depth + 1);
        return;
      }
      if (Object.getPrototypeOf(value) !== Object.prototype && Object.getPrototypeOf(value) !== null)
        throw new TypeError(`${path}: only plain objects can be canonicalized`);
      for (const [key, child] of Object.entries(value)) {
        assertCanonical(key, `${path} key`, depth + 1);
        assertCanonical(child, `${path}.${key}`, depth + 1);
      }
      return;
    default:
      throw new TypeError(`${path}: ${typeof value} is not valid JSON`);
  }
}

/** RFC 8785 (JCS) serialization. */
export function canonicalJson(value: unknown): string {
  assertCanonical(value, "$", 0);
  const text = canonicalize(value);
  if (text === undefined) throw new TypeError("$: value cannot be canonicalized");
  return text;
}
