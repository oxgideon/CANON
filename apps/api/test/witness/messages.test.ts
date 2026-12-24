import { afterAll, afterEach, beforeAll, expect, it, vi } from "vitest";
import type { Api } from "../harness.js";
import { lies } from "../attacks/claims.js";
import { type Payment, submitDirectly, vaultBalance } from "../attacks/client.js";
import { type World, createWorld, until } from "./world.js";

// M-2a, for what only the witness can cause: it cannot be reached, or CANON restarted in the middle of a payment.
let world: World;
beforeAll(async () => void (world = await createWorld()), 90_000);
afterAll(() => world?.close());
afterEach(async () => {
  vi.restoreAllMocks();
  await world.stopAll();
});

/** Asks again, and requires the answer to agree with the chain. */
async function honest(api: Api, p: Payment) {
  const answer = await world.ask(api, p);
  expect(await lies(world.chain, answer.status, answer.body, p)).toEqual([]);
  return answer;
}

it("says that a payment was charged when the witness is lost right after the settlement", async () => {
  const api = await world.start();
  const [p, before] = [await world.pay(api), await vaultBalance(world.chain)];
  const { store } = api;
  const lose = () => {
    world.proxy.fault = () => "cut";
    world.proxy.cutAll();
  };
  // The settlement is on the chain and on record. The decision about it can no longer be made.
  const save = store.saveCandidate.bind(store);
  vi.spyOn(store, "saveCandidate").mockImplementationOnce(async (candidate) => (await save(candidate), lose()));
  try {
    const first = await honest(api, p);
    expect((await vaultBalance(world.chain)) - before).toBe(2000n);
    expect(first.body).toMatchObject({ payment: { status: "charged_not_final" }, error: { message: expect.stringMatching(/was charged.*Do not sign another/) } });
    const again = await honest(api, p);
    expect([again.status, again.body.error.code, again.body.payment.status]).toEqual([503, "UPSTREAM_UNAVAILABLE", "charged_not_final"]);
    // Once the chain is final, the answer says so, still without the witness.
    await world.chain.test.mine({ blocks: 2 });
    expect((await honest(api, p)).body.payment.status).toBe("charged_final");
  } finally {
    world.proxy.fault = () => "pass";
  }
  await until(() => world.status(api), (s) => s === "active", 30_000);
  expect((await honest(api, p)).status).toBe(200);
}, 60_000);

it("tells the truth about a payment that waits for the operators after a restart", async () => {
  let api = await world.start();
  const [open, taken] = [await world.pay(api), await world.pay(api)];
  vi.spyOn(api.service.payments, "settle").mockRejectedValue(new Error("the process stopped"));
  await honest(api, open);
  await honest(api, taken);
  await world.stop(api);
  await submitDirectly(world.chain, taken);
  api = await world.start();
  const [a, b] = [await honest(api, open), await honest(api, taken)];
  expect([a.body.error.code, a.body.payment.status, b.body.error.code, b.body.payment.status]).toEqual(["PAYMENT_HELD", "not_submitted", "PAYMENT_HELD", "charged_not_final"]);
  for (const { body } of [a, b]) expect(body.error.message).toMatch(/waits for the operator.*Do not sign another/);
}, 60_000);

it("promises nothing about a payment that was never registered, and says so when it is taken after all", async () => {
  let api = await world.start();
  const p = await world.pay(api);
  // The process stops between its own record and the witness.
  vi.spyOn(api.service.payments.decider, "register").mockRejectedValueOnce(new Error("the process stopped"));
  await honest(api, p);
  await world.stop(api);
  api = await world.start();
  const waiting = await honest(api, p);
  expect([waiting.body.error.code, waiting.body.payment.status]).toEqual(["PAYMENT_HELD", "not_submitted"]);
  await submitDirectly(world.chain, p);
  const after = await honest(api, p);
  expect([after.body.error.code, after.body.payment.status]).toEqual(["PAYMENT_HELD", "charged_not_final"]);
  expect(after.body.error.message).toMatch(/Do not sign another/);
}, 60_000);
