export type ErrorCode =
  | "INVALID_REQUEST"
  | "PARSE_FAILED"
  | "NOT_FOUND"
  | "SOURCE_NOT_CONFIGURED"
  | "UPSTREAM_UNAVAILABLE"
  | "UPSTREAM_INVALID"
  | "URL_NOT_ALLOWED"
  | "PAYLOAD_TOO_LARGE"
  | "NONCE_REUSED"
  | "UNAUTHORIZED"
  | "RATE_LIMITED"
  | "OVERLOADED"
  | "PAYMENT_ERROR"
  | "PAYMENT_MISMATCH"
  | "PAYMENT_IN_PROGRESS"
  | "PAYMENT_HELD"
  | "REFUND_DUE"
  | "RESPONSE_EXPIRED"
  | "INTERNAL";

const STATUS: Record<ErrorCode, number> = {
  INVALID_REQUEST: 400,
  PARSE_FAILED: 422,
  NOT_FOUND: 404,
  SOURCE_NOT_CONFIGURED: 501,
  UPSTREAM_UNAVAILABLE: 503,
  UPSTREAM_INVALID: 502,
  URL_NOT_ALLOWED: 400,
  PAYLOAD_TOO_LARGE: 413,
  NONCE_REUSED: 409,
  UNAUTHORIZED: 401,
  RATE_LIMITED: 429,
  OVERLOADED: 503,
  PAYMENT_ERROR: 502,
  PAYMENT_MISMATCH: 403,
  PAYMENT_IN_PROGRESS: 409,
  PAYMENT_HELD: 409,
  REFUND_DUE: 410,
  RESPONSE_EXPIRED: 410,
  INTERNAL: 500,
};

/** An error whose message is safe to return to callers. */
export class CanonError extends Error {
  readonly status: number;
  constructor(
    readonly code: ErrorCode,
    message: string,
    options?: { cause?: unknown },
  ) {
    super(message, options);
    this.name = "CanonError";
    this.status = STATUS[code];
  }
}
