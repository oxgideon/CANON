import { type ApiError, type CallOutcome, type Payment, type PaymentState, canRetry } from "./api";

export interface Call { path: string; init?: RequestInit }
/** A payment without its response yet. The payment and its secret are the only way to that response. */
export interface Saved {
  call: Call;
  payment: Payment;
  /** What the API last said about it. */
  last?: { code: string; message: string; payment: PaymentState | null };
  /** The browser would not store it, so it is gone when the page is closed. */
  onlyHere?: boolean;
}

const PREFIX = "canon:payment:";
const keyOf = ({ payment }: Saved) => PREFIX + payment.retrievalNonce;

/**
 * Payments that are not settled for good, in the browser's storage. Each has an entry of its own, so that tabs do not
 * overwrite each other's. If nothing can be stored, they are held on the page.
 */
export class UnresolvedPayments {
  readonly #here = new Map<string, Saved>();
  constructor(readonly storage: () => Storage | null) {}

  keep(saved: Saved): void {
    const { onlyHere: _, ...entry } = saved;
    try {
      const storage = this.storage();
      if (!storage) throw new Error("no storage");
      storage.setItem(keyOf(saved), JSON.stringify(entry));
      this.#here.delete(keyOf(saved));
    } catch {
      this.#here.set(keyOf(saved), { ...entry, onlyHere: true });
    }
  }

  forget(saved: Saved): void {
    this.#here.delete(keyOf(saved));
    try {
      this.storage()?.removeItem(keyOf(saved));
    } catch {
      // Then it was never stored.
    }
  }

  list(): Saved[] {
    const stored: Saved[] = [];
    try {
      const storage = this.storage();
      for (let i = 0; storage && i < storage.length; i++) {
        const key = storage.key(i);
        if (!key?.startsWith(PREFIX)) continue;
        const saved = read(storage.getItem(key));
        if (saved) stored.push(saved);
      }
    } catch {
      // Storage is off.
    }
    return [...stored, ...this.#here.values()];
  }

  /** A payment already made for exactly this call that a new one could double. */
  for(call: Call): Saved | undefined {
    return this.list().find((s) => !mayPayAgain(s) && JSON.stringify([s.call.path, s.call.init ?? null]) === JSON.stringify([call.path, call.init ?? null]));
  }
}

function read(text: string | null): Saved | null {
  try {
    const saved = JSON.parse(text ?? "null") as Saved | null;
    return saved?.call?.path && saved.payment?.header && saved.payment.retrievalNonce ? saved : null;
  } catch {
    return null;
  }
}

/**
 * Another payment for the same call cannot be a second charge for one response: either the response of this one is gone
 * for good, or the API looked at this one and asked for another. An API that does not say what it found is not trusted.
 */
export const mayPayAgain = ({ last }: Saved): boolean => ["RESPONSE_EXPIRED", "REFUND_DUE"].includes(last?.code ?? "") || (last?.code === "PAYMENT_REQUIRED" && last.payment !== null);

/** Only this rules a charge out for ever. A refusal, an expiry or an error does not. */
const isOver = (state: PaymentState | null | undefined) => state?.status === "never_charged_final";

/**
 * Asks for the response of a payment, up to three times, always with the same payment, so it is charged at most once.
 * Saves the payment first, and forgets it only once there is a response or it can never be charged.
 */
export async function collect(saved: Saved, ask: () => Promise<CallOutcome>, payments: UnresolvedPayments, pauseMs = 2000): Promise<CallOutcome> {
  payments.keep(saved);
  for (let tries = 1; ; tries++) {
    try {
      const outcome = await ask();
      if ("envelope" in outcome || isOver(outcome.payment)) payments.forget(saved);
      else payments.keep({ ...saved, last: { code: "PAYMENT_REQUIRED", message: outcome.paymentRequired.error ?? "The API did not accept this payment", payment: outcome.payment } });
      return outcome;
    } catch (error) {
      const { code, message, payment } = error as ApiError;
      if (isOver(payment)) payments.forget(saved);
      else payments.keep({ ...saved, last: { code: code ?? "ERROR", message, payment: payment ?? null } });
      if (tries === 3 || isOver(payment) || !canRetry(error as ApiError)) throw error;
      await new Promise((resolve) => setTimeout(resolve, pauseMs));
    }
  }
}
