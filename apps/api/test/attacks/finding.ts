import { it } from "vitest";

/**
 * An attack that still works. The test body states the secure behaviour, and this expects it to fail with exactly the
 * symptom found in the review. It breaks as soon as the attack stops working, or fails for some other reason. When a
 * finding is fixed, replace `openFinding(name, symptom, body)` with `it(name, body)`.
 */
export function openFinding(name: string, symptom: RegExp, body: () => Promise<unknown>, timeout = 30_000): void {
  it(`OPEN ${name}`, async () => {
    const failure = await body().then(() => null, (error: Error) => error);
    if (!failure) throw new Error("This attack no longer works. Turn openFinding into it, so that it stays fixed.");
    if (!symptom.test(failure.message)) throw new Error(`The attack failed for a different reason than the one on record (${symptom})`, { cause: failure });
  }, timeout);
}
