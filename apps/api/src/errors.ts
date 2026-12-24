import { CanonError } from "@canon/core";
import { ZodError } from "zod";
import type { PaymentView } from "./payment-state.js";

export interface ErrorBody {
  error: { code: string; message: string; details?: { path: string; message: string }[] };
  payment?: PaymentView;
}

/** Turns any thrown value into something safe to send. Unexpected errors are not described to the caller. */
export function publicError(error: unknown): { status: number; body: ErrorBody } {
  if (error instanceof CanonError) return { status: error.status, body: { error: { code: error.code, message: error.message } } };
  if (error instanceof ZodError) {
    const details = error.issues.map((issue) => ({ path: issue.path.join("."), message: issue.message }));
    const first = details[0];
    return { status: 400, body: { error: { code: "INVALID_REQUEST", message: first ? `${first.path ? `${first.path}: ` : ""}${first.message}` : "Invalid request", details } } };
  }
  const { statusCode, message } = (error ?? {}) as { statusCode?: number; message?: string };
  // Fastify's own request errors, such as malformed JSON or an oversized body.
  if (statusCode && statusCode >= 400 && statusCode < 500)
    return { status: statusCode, body: { error: { code: statusCode === 413 ? "PAYLOAD_TOO_LARGE" : statusCode === 429 ? "RATE_LIMITED" : "INVALID_REQUEST", message: message ?? "Invalid request" } } };
  return { status: 500, body: { error: { code: "INTERNAL", message: "Internal error" } } };
}
