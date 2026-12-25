"use client";
import type { CanonicalEnvelope } from "@canon/core/verify";
import type { PaymentRequired } from "@x402/core/types";
import { useCallback, useEffect, useState } from "react";

export const API_URL = (process.env.NEXT_PUBLIC_API_URL || "http://localhost:4000").replace(/\/$/, "");
/** Who signs the responses that nobody paid for. Set at build time, it is a stronger check than asking the API. */
export const PINNED_SIGNER = process.env.NEXT_PUBLIC_CANON_SIGNER || null;

export interface Amount { decimal: string; units: string; decimals: number }
export type PaymentView = { status: "not_paid" } | { status: "reversed" } | { status: "paid"; final: boolean; signedTransactionHash: string | null; correction: unknown; amount: Amount; payer: string; transactionHash: string; explorerUrl: string };
export interface Receipt {
  id: string; endpoint: string; transport: string; payloadHash: string; nonce: string; signer: string; signature: string; issuedAt: string; expiresAt: string;
  isStale: boolean; latencyMs: number; payment: PaymentView; checkpoint: { id: string; root: string; transactionHash: string | null } | null;
}
export interface Stats {
  verifiedCalls: number; paidCalls: number; usdgFees: Amount;
  feeVault: { status: "ok" | "not_configured" | "not_a_fee_vault" | "unavailable"; collected: Amount | null; unrouted: Amount | null };
  checkpoint: { status: "ok" | "not_configured" | "unavailable"; latest: { id: string; root: string; leafCount: number; committedAt: string } | null };
}
export interface Info {
  signer: { address: string; free: string; authorizedOnchain: boolean | null };
  chain: { id: number; explorerUrl: string };
  payments: { enforced: boolean; asset: { address: string }; payTo: string | null };
  endpoints: { method: string; path: string; tool: string; price: Amount }[];
  tiers: { tier: number; name: string; requestsPerMinute: number; discountBps: number; queuePriority: number; minimumStake: string | null }[];
  sources: { quotes: string[]; equitiesWithFeeds: string[]; secEdgar: boolean };
}

/** What became of the payment in a request, as the API found it on the chain. Sent with every error about one. */
export interface PaymentState {
  status: "not_submitted" | "may_be_charged" | "charged_not_final" | "charged_final" | "never_charged_final";
  authorizationNonce: string | null;
  transactionHash: string | null;
  validBefore: string | null;
}

export class ApiError extends Error {
  constructor(readonly code: string, message: string, readonly status = 0, readonly payment: PaymentState | null = null) {
    super(message);
  }
}

async function send(path: string, init?: RequestInit): Promise<Response> {
  try {
    return await fetch(API_URL + path, init);
  } catch {
    throw new ApiError("OFFLINE", `The CANON API at ${API_URL} could not be reached`);
  }
}

async function unwrap<T>(response: Response): Promise<T> {
  const body = await response.json().catch(() => null);
  if (!response.ok) throw new ApiError(body?.error?.code ?? "HTTP_ERROR", body?.error?.message ?? `HTTP ${response.status}`, response.status, body?.payment ?? null);
  // A reply that was cut off is no reply. It must not pass for the response that somebody paid for.
  if (typeof body !== "object" || body === null) throw new ApiError("BAD_REPLY", "The reply of the CANON API was cut off");
  return body as T;
}

export const getJson = async <T,>(path: string) => unwrap<T>(await send(path));
export const postJson = async <T,>(path: string, body: unknown) =>
  unwrap<T>(await send(path, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(body) }));

export type CallOutcome = { envelope: CanonicalEnvelope; receiptId: string | null } | { paymentRequired: PaymentRequired; payment: PaymentState | null };

/** A signed payment and the secret that fetches its response. Both are reused for every attempt. */
export interface Payment { header: string; retrievalNonce: string }

/** True if asking again with the same payment can still succeed. */
export const canRetry = (error: ApiError) => error.status === 0 || error.status === 409 || error.status === 429 || error.status >= 500;

const nonceOf = ({ header }: Payment) => (JSON.parse(atob(header)) as { payload: { authorization: { nonce: string } } }).payload.authorization.nonce;

export async function callOracle(path: string, init: RequestInit = {}, payment?: Payment): Promise<CallOutcome> {
  const response = await send(path, { ...init, headers: { ...init.headers, ...(payment && { "PAYMENT-SIGNATURE": payment.header, "X-Canon-Retrieval-Nonce": payment.retrievalNonce }) } });
  if (response.status === 402) {
    const { payment: state = null, ...paymentRequired } = await response.json().catch(() => {
      throw new ApiError("BAD_REPLY", "The reply of the CANON API was cut off");
    });
    return { paymentRequired, payment: state };
  }
  const envelope = await unwrap<CanonicalEnvelope>(response);
  // Whoever took over the API could answer a paid request with a response that says that nobody paid.
  if (payment && envelope.attestation?.paymentAuthorizationNonce !== nonceOf(payment)) throw new ApiError("BAD_REPLY", "The CANON API answered with something else than the response to this payment");
  return { envelope, receiptId: response.headers.get("x-canon-receipt") };
}

/** Loads a path, and reloads it on an interval while the tab is visible. Old data is kept if a reload fails. */
export function useApi<T>(path: string | null, intervalMs?: number) {
  const [state, setState] = useState<{ data: T | null; error: ApiError | null }>({ data: null, error: null });
  const reload = useCallback(async () => {
    if (!path) return;
    try {
      const data = await getJson<T>(path);
      setState({ data, error: null });
    } catch (error) {
      setState((old) => ({ ...old, error: error as ApiError }));
    }
  }, [path]);
  useEffect(() => {
    void reload();
    const refresh = () => document.visibilityState === "visible" && void reload();
    window.addEventListener("canon:receipt", refresh);
    const timer = intervalMs ? setInterval(refresh, intervalMs) : undefined;
    return () => {
      clearInterval(timer);
      window.removeEventListener("canon:receipt", refresh);
    };
  }, [reload, intervalMs]);
  return { ...state, reload };
}

export const short = (hex: string, lead = 6, tail = 4) => `${hex.slice(0, lead + 2)}…${hex.slice(-tail)}`;
export function ago(iso: string): string {
  const seconds = Math.max(0, Math.round((Date.now() - Date.parse(iso)) / 1000));
  if (seconds < 60) return `${seconds}s ago`;
  if (seconds < 3600) return `${Math.floor(seconds / 60)}m ago`;
  if (seconds < 86_400) return `${Math.floor(seconds / 3600)}h ago`;
  return `${Math.floor(seconds / 86_400)}d ago`;
}
export const ENDPOINT_LABEL: Record<string, string> = {
  "/v1/normalize": "Normalize", "/v1/quote": "Stock quote", "/v1/dex/liquidity": "DEX liquidity", "/v1/wallet/state": "Wallet state", "/v1/tx/decode": "Transaction",
};
