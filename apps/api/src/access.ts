import { type ChainContext, CanonError, rpc } from "@canon/core";
import { type Address, type Hex, getAddress, isAddress, verifyTypedData } from "viem";
import type { Config } from "./config.js";
import { stakingAbi } from "./contracts.js";

export const TIER_NAMES = ["Public", "Builder", "Professional", "Institutional"] as const;
const WINDOW_SECONDS = 300;
// Short, because stakes can be withdrawn at any time and a tier should end with them.
const CACHE_MS = 10_000;

export const ACCESS_TYPES = {
  AccessRequest: [
    { name: "wallet", type: "address" },
    { name: "audience", type: "string" },
    { name: "timestamp", type: "uint64" },
  ],
} as const;

export interface Access {
  wallet: Address | null;
  tier: 0 | 1 | 2 | 3;
}

/** Maps a signed wallet header to a staking tier. */
export class AccessControl {
  readonly #cache = new Map<Address, { tier: Access["tier"]; until: number }>();

  constructor(
    readonly config: Config,
    readonly chain: ChainContext,
  ) {}

  async resolve(headers: Record<string, unknown>): Promise<Access> {
    const [wallet, timestamp, signature] = ["x-canon-wallet", "x-canon-timestamp", "x-canon-signature"].map((h) => headers[h]);
    if (wallet === undefined && timestamp === undefined && signature === undefined) return { wallet: null, tier: 0 };
    if (typeof wallet !== "string" || !isAddress(wallet) || typeof timestamp !== "string" || !/^\d{10}$/.test(timestamp) || typeof signature !== "string")
      throw new CanonError("UNAUTHORIZED", "Send all of x-canon-wallet, x-canon-timestamp (Unix seconds) and x-canon-signature");
    if (Math.abs(Date.now() / 1000 - Number(timestamp)) > WINDOW_SECONDS)
      throw new CanonError("UNAUTHORIZED", `x-canon-timestamp must be within ${WINDOW_SECONDS} seconds of now`);
    const address = getAddress(wallet);
    const valid = await verifyTypedData({
      address,
      domain: { name: "CANON Access", version: "1", chainId: this.config.chain.chainId },
      types: ACCESS_TYPES,
      primaryType: "AccessRequest",
      // Naming the audience stops a signature given to one CANON deployment from working at another.
      message: { wallet: address, audience: this.config.publicUrl, timestamp: BigInt(timestamp) },
      signature: signature as Hex,
    }).catch(() => false);
    if (!valid) throw new CanonError("UNAUTHORIZED", "The access signature is not valid for this wallet");
    return { wallet: address, tier: await this.#tier(address) };
  }

  async #tier(wallet: Address): Promise<Access["tier"]> {
    const address = this.config.env.STAKING_ADDRESS;
    if (!address) return 0;
    const cached = this.#cache.get(wallet);
    if (cached && cached.until > Date.now()) return cached.tier;
    const tier = (await rpc(this.chain.client.readContract({ address, abi: stakingAbi, functionName: "getTier", args: [wallet] }))) as Access["tier"];
    if (this.#cache.size > 10_000) this.#cache.clear();
    this.#cache.set(wallet, { tier, until: Date.now() + CACHE_MS });
    return tier;
  }

  rateLimit(tier: Access["tier"]): number {
    return this.config.env.TIER_RATE_LIMITS[tier];
  }

  /** Rounds up, so a discount never makes a priced call free by rounding. */
  price(base: bigint, tier: Access["tier"]): bigint {
    const keep = BigInt(10_000 - this.config.env.TIER_DISCOUNT_BPS[tier]);
    return (base * keep + 9_999n) / 10_000n;
  }
}
