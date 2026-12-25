import { signEnvelope } from "@canon/core";
import { privateKeyToAccount } from "viem/accounts";
import { afterEach, expect, it, vi } from "vitest";
import { type ApiError, callOracle } from "../lib/api";
import { checkResponse } from "../lib/pay";

const signer = privateKeyToAccount(`0x${"11".repeat(32)}`);
const nonce = `0x${"ab".repeat(32)}`;
const now = new Date().toISOString();
const payload = {
  schemaVersion: "canon/3", endpoint: "/v1/normalize", sourceType: "inline", request: {}, sources: [{ name: "inline", type: "inline", role: "data", locator: null, fetchedAt: now, observedAt: null, maxAgeSeconds: 60, latencyMs: 0, blockNumber: null, contentHash: null }],
  observedAt: null, maxAgeSeconds: 60, isStale: true, data: { format: "json", recordPath: null, recordCount: 0, returnedCount: 0, fields: [], records: [] }, validation: { status: "passed", checks: [], warnings: [] },
} as unknown as Parameters<typeof signEnvelope>[0];
const sign = (paid: boolean) => signEnvelope(payload, { chainId: 4663, ttlSeconds: 300, nonce: `0x${"cd".repeat(32)}`, payment: paid ? { transactionHash: `0x${"ef".repeat(32)}`, authorizationNonce: nonce } : null }, signer);
const options = { pin: null, signer: signer.address, client: null, lists: async () => [], published: async () => signer.address };
afterEach(() => vi.unstubAllGlobals());

// What is valid, with real keepers and a real register, is in apps/api/test/witness/changeover.test.ts.
it("calls no response valid on one signature if it says that somebody paid", async () => {
  expect(await checkResponse(await sign(false), options)).toMatchObject({ tone: "good", label: "Signed, and not a paid response" });
  expect(await checkResponse(await sign(true), options)).toMatchObject({ tone: "warn", label: "Payment not verified" });
  expect(await checkResponse(await sign(false), { ...options, signer: `0x${"22".repeat(20)}` })).toMatchObject({ tone: "bad" });
  expect(await checkResponse({ ...(await sign(true)), data: {} }, options)).toMatchObject({ tone: "bad" });
  for (const nothing of [null, 1, {}, { schemaVersion: "canon/2" }]) expect(await checkResponse(nothing, options)).toMatchObject({ tone: "bad" });
});

it("takes no free response, and no response to another payment, for the one that was paid for", async () => {
  const payment = { header: btoa(JSON.stringify({ payload: { authorization: { nonce } } })), retrievalNonce: "0x" };
  const answer = (envelope: unknown) => vi.stubGlobal("fetch", async () => Response.json(envelope));
  answer(await sign(true));
  expect(await callOracle("/v1/normalize", {}, payment)).toHaveProperty("envelope");
  answer(await sign(false));
  await expect(callOracle("/v1/normalize", {}, payment)).rejects.toMatchObject({ code: "BAD_REPLY" } satisfies Partial<ApiError>);
  expect(await callOracle("/v1/normalize")).toHaveProperty("envelope");
  answer({ ...(await sign(true)), attestation: { ...(await sign(true)).attestation, paymentAuthorizationNonce: `0x${"12".repeat(32)}` } });
  await expect(callOracle("/v1/normalize", {}, payment)).rejects.toMatchObject({ code: "BAD_REPLY" });
});
