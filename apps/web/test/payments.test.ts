import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { ApiError, callOracle } from "../lib/api";
import { type Saved, UnresolvedPayments, collect, mayPayAgain } from "../lib/payments";

// A payment and its secret are the only way to a response that was paid for. The page may forget them only once there is
// a response, or a finalized block has ruled a charge out.
function memory(): Storage {
  const values = new Map<string, string>();
  return {
    get length() { return values.size; },
    key: (i) => [...values.keys()][i] ?? null, getItem: (k) => values.get(k) ?? null, setItem: (k, v) => void values.set(k, v), removeItem: (k) => void values.delete(k), clear: () => values.clear(),
  };
}
const saved = (n = 1, path = "/v1/quote?symbol=AAPL"): Saved => ({ call: { path }, payment: { header: btoa(JSON.stringify({ payload: { authorization: { nonce: `0x${n}` } } })), retrievalNonce: `0x${String(n).padStart(64, "0")}` } });
let disk: Storage;
let payments: UnresolvedPayments;
/** What a page finds after a reload, or another tab. */
const reloaded = () => new UnresolvedPayments(() => disk).list();
beforeEach(() => {
  disk = memory();
  payments = new UnresolvedPayments(() => disk);
});
afterEach(() => vi.unstubAllGlobals());
const answer = (status: number, body: unknown) => vi.stubGlobal("fetch", vi.fn(async () => new Response(typeof body === "string" ? body : JSON.stringify(body), { status })));
const ask = (one: Saved) => collect(one, () => callOracle(one.call.path, one.call.init, one.payment), payments, 0);

const STATES = ["not_submitted", "may_be_charged", "charged_not_final", "charged_final", undefined];
const ERRORS: [number, string][] = [[400, "INVALID_REQUEST"], [401, "UNAUTHORIZED"], [403, "PAYMENT_MISMATCH"], [404, "NOT_FOUND"], [409, "PAYMENT_HELD"], [409, "NONCE_REUSED"], [410, "RESPONSE_EXPIRED"], [410, "REFUND_DUE"], [422, "PARSE_FAILED"], [429, "RATE_LIMITED"], [500, "INTERNAL"], [502, "PAYMENT_ERROR"], [503, "OVERLOADED"]];
for (const [status, code] of ERRORS)
  it(`keeps the payment after ${status} ${code}, unless a finalized block rules a charge out`, async () => {
    for (const state of STATES) {
      answer(status, { error: { code, message: "m" }, ...(state && { payment: { status: state } }) });
      await expect(ask(saved())).rejects.toMatchObject({ code });
      expect([state, reloaded()]).toEqual([state, [expect.objectContaining(saved())]]);
    }
    answer(status, { error: { code, message: "m" }, payment: { status: "never_charged_final" } });
    await expect(ask(saved())).rejects.toBeInstanceOf(ApiError);
    expect(reloaded()).toEqual([]);
  });

it("keeps the payment after a 402, unless a finalized block rules a charge out", async () => {
  for (const state of STATES) {
    answer(402, { x402Version: 2, accepts: [], ...(state && { payment: { status: state } }) });
    expect(await ask(saved())).toMatchObject({ paymentRequired: { x402Version: 2 } });
    expect(reloaded()).toHaveLength(1);
  }
  answer(402, { x402Version: 2, accepts: [], payment: { status: "never_charged_final" } });
  await ask(saved());
  expect(reloaded()).toEqual([]);
});

it("keeps the payment without an answer, or with one that was cut off, and drops it with a response", async () => {
  vi.stubGlobal("fetch", vi.fn(async () => Promise.reject(new TypeError("network"))));
  await expect(ask(saved())).rejects.toMatchObject({ code: "OFFLINE" });
  expect(fetch).toHaveBeenCalledTimes(3);
  expect(reloaded()).toHaveLength(1);
  for (const cut of ['{"endpoint":"/v1/quo', "", "null", "<html>"]) {
    answer(200, cut);
    await expect(ask(saved())).rejects.toBeInstanceOf(ApiError);
    expect([cut, reloaded().length]).toEqual([cut, 1]);
  }
  // Nor is it the response if it says that nobody paid, or that another payment was made.
  for (const paymentAuthorizationNonce of [null, "0x2"]) {
    answer(200, { endpoint: "/v1/quote", attestation: { paymentAuthorizationNonce } });
    await expect(ask(saved())).rejects.toMatchObject({ code: "BAD_REPLY" });
    expect(reloaded()).toHaveLength(1);
  }
  answer(200, { endpoint: "/v1/quote", attestation: { paymentAuthorizationNonce: "0x1" } });
  expect(await ask(saved())).toMatchObject({ envelope: { endpoint: "/v1/quote" } });
  expect(reloaded()).toEqual([]);
});

it("saves the payment before it is sent", async () => {
  vi.stubGlobal("fetch", vi.fn(async () => (expect(reloaded()).toHaveLength(1), new Response(JSON.stringify({ attestation: { paymentAuthorizationNonce: "0x1" } })))));
  await ask(saved());
  expect(fetch).toHaveBeenCalledTimes(1);
});

it("keeps several payments apart, also from different tabs, and finds the one for a call", async () => {
  const other = new UnresolvedPayments(() => disk);
  payments.keep(saved(1));
  other.keep(saved(2, "/v1/tx/decode?hash=0x1"));
  expect(reloaded()).toHaveLength(2);
  expect(payments.for({ path: "/v1/tx/decode?hash=0x1" })?.payment).toEqual(saved(2).payment);
  expect(payments.for({ path: "/v1/quote?symbol=TSLA" })).toBeUndefined();
  other.forget(saved(1));
  expect(payments.list().map((s) => s.payment)).toEqual([saved(2).payment]);
});

it("holds a payment on the page, and says that it is only there, if the browser stores nothing", () => {
  const full = { ...memory(), setItem: () => { throw new Error("QuotaExceededError"); } };
  for (const storage of [() => full, () => { throw new Error("SecurityError"); }, () => null]) {
    const page = new UnresolvedPayments(storage as () => Storage);
    page.keep(saved());
    expect(page.list()).toMatchObject([{ ...saved(), onlyHere: true }]);
  }
});

it("is not confused by damaged or foreign entries", () => {
  disk.setItem("canon:payment:x", "{");
  disk.setItem("canon:payment:y", "null");
  disk.setItem("theme", "dark");
  payments.keep(saved());
  expect(reloaded()).toHaveLength(1);
});

it("offers another payment for the same call only if that cannot be a second charge for one response", () => {
  const call = { path: "/v1/quote?symbol=AAPL" };
  const after = (code: string, status: string | null) => {
    payments.keep({ ...saved(), last: { code, message: "m", payment: status ? { status: status as "not_submitted", authorizationNonce: null, transactionHash: null, validBefore: null } : null } });
    const [one] = payments.list();
    expect(Boolean(payments.for(call))).toBe(!mayPayAgain(one!));
    return mayPayAgain(one!);
  };
  payments.keep(saved());
  expect(payments.for(call)).toBeDefined();
  for (const code of ["OFFLINE", "PAYMENT_ERROR", "PAYMENT_HELD", "OVERLOADED", "RATE_LIMITED", "INVALID_REQUEST", "PAYMENT_MISMATCH"]) for (const status of ["not_submitted", "may_be_charged", "charged_final", null]) expect([code, status, after(code, status)]).toEqual([code, status, false]);
  // A 402 from an API that does not say what it found is no proof.
  expect([after("PAYMENT_REQUIRED", null), after("PAYMENT_REQUIRED", "not_submitted"), after("RESPONSE_EXPIRED", "charged_final"), after("REFUND_DUE", "charged_final")]).toEqual([false, true, true, true]);
  expect(reloaded()).toHaveLength(1);
});
