/**
 * What may be said about whether a payment was charged. Only this file puts that into words, and only from what
 * `PaymentGate.stateOf` found out. Every other error says what went wrong, and nothing about money.
 */
export type PaymentStatus =
  /** CANON has not submitted it. Whoever holds it still can, until it expires. */
  | "not_submitted"
  /** Nobody can say yet, or it could not be checked. */
  | "may_be_charged"
  /** On the chain, but a reorganization could still undo it. */
  | "charged_not_final"
  | "charged_final"
  /** A finalized block shows that it can no longer be charged. */
  | "never_charged_final";

/** Sent as `payment` with every error about a request that holds a payment. */
export interface PaymentView {
  status: PaymentStatus;
  authorizationNonce: string | null;
  transactionHash: string | null;
  /** Until when the authorization can be used. */
  validBefore: string | null;
}
export interface PaymentState extends PaymentView {
  /** Why it cannot be said for certain, or how it is known. */
  because?: string;
  /** Asking again can still lead to a response. */
  retry: boolean;
  /** Another payment for the same call cannot become a second charge. */
  mayPayAgain: boolean;
}

/** What payers can always rely on: the token accepts an authorization once. */
const RETRY = "Retry with the same payment and retrieval nonce; it cannot be charged twice. Do not sign another payment";

export function describe({ status, because, transactionHash, validBefore, retry, mayPayAgain }: PaymentState): string {
  const isPast = validBefore !== null && Date.parse(validBefore) <= Date.now();
  switch (status) {
    case "not_submitted": {
      const fact = `CANON has not submitted this payment. ${isPast ? `It expired at ${validBefore}, which is final once a finalized block is later than that` : `It can still be used until ${validBefore ?? "it expires"}`}.`;
      return retry ? `${fact} ${mayPayAgain ? "To use it, keep it and its retrieval nonce" : RETRY}.` : fact;
    }
    case "may_be_charged":
      return `${because ?? "It is not certain yet what became of this payment"}, so it may have been charged. ${RETRY}.`;
    case "charged_not_final":
      return `This payment was charged, in transaction ${transactionHash}, which is not final yet. ${retry ? `${RETRY}.` : "It cannot be charged again."}`;
    case "charged_final":
      return `${because ? `${because}. ` : ""}This payment was charged, in transaction ${transactionHash}, which is final. ${retry ? `${RETRY}.` : "It cannot be charged again."}`;
    case "never_charged_final":
      return "This payment was not charged and never will be: a finalized block shows that it can no longer be used.";
  }
}

export const view = ({ status, authorizationNonce, transactionHash, validBefore }: PaymentState): PaymentView => ({ status, authorizationNonce, transactionHash, validBefore });

/** Puts what went wrong and what became of the payment into one text. */
export const withPayment = (message: string, state: PaymentState | null): string => (state ? `${message.replace(/[.\s]+$/, "")}. ${describe(state)}` : message);
