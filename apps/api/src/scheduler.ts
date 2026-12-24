import { CanonError } from "@canon/core";

interface Waiter {
  tier: number;
  since: number;
  start: () => void;
  reject: (error: CanonError) => void;
}

/** Waiting this long counts as much as one tier, so higher tiers go first but nobody waits forever. */
const AGING_MS = 2000;

/**
 * Caps how many reads run at once. While there is spare capacity everyone starts immediately. When there is
 * none, the highest staking tier goes next, and a full queue turns away the lowest tier first.
 *
 * The queue is in this process's memory. Several API instances each order only their own requests; see
 * "Running several API instances" in docs/DEPLOYMENT.md for what shared ordering would take.
 */
export class PriorityScheduler {
  #running = 0;
  readonly #waiting: Waiter[] = [];

  constructor(
    readonly limits: { concurrency: number; queue: number; timeoutMs: number },
    readonly now: () => number = Date.now,
  ) {}

  async run<T>(tier: number, work: () => Promise<T>): Promise<T> {
    if (this.#running < this.limits.concurrency) this.#running++;
    else await this.#wait(tier);
    try {
      return await work();
    } finally {
      // Hand this slot straight to the next waiter, so a new arrival cannot slip in between.
      const next = this.#next();
      if (next) next.start();
      else this.#running--;
    }
  }

  #wait(tier: number): Promise<void> {
    return new Promise((resolve, reject) => {
      const waiter: Waiter = {
        tier, since: this.now(),
        start: () => (clearTimeout(timer), resolve()),
        reject: (error) => (clearTimeout(timer), reject(error)),
      };
      const timer = setTimeout(() => this.#drop(waiter, "The service is busy and this request waited too long"), this.limits.timeoutMs);
      this.#waiting.push(waiter);
      if (this.#waiting.length > this.limits.queue) this.#drop(this.#lowest(), "The service is busy and its queue is full");
    });
  }

  #rank = (w: Waiter) => w.tier + (this.now() - w.since) / AGING_MS;

  #next(): Waiter | undefined {
    let best: Waiter | undefined;
    for (const w of this.#waiting) if (!best || this.#rank(w) > this.#rank(best)) best = w;
    if (best) this.#waiting.splice(this.#waiting.indexOf(best), 1);
    return best;
  }

  /** On a tie, the newest. */
  #lowest(): Waiter {
    return this.#waiting.reduce((low, w) => (this.#rank(w) <= this.#rank(low) ? w : low));
  }

  #drop(waiter: Waiter, message: string) {
    const index = this.#waiting.indexOf(waiter);
    if (index >= 0) this.#waiting.splice(index, 1);
    waiter.reject(new CanonError("OVERLOADED", `${message}. It was not charged; retry shortly.`));
  }
}
