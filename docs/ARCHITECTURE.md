# Architecture

## A call from start to finish

REST routes and MCP tools both call `CanonService.call` (`apps/api/src/service.ts`):

1. Validate the input. Invalid requests are never asked for payment.
2. If payment is on, verify the x402 authorization and claim it in the database.
3. Read the source. On failure, release the claim: nothing is charged.
4. Build and sign the envelope, then verify it as a client would.
5. Settle the payment, then confirm it by reading the transaction from the chain.
6. Record the receipt and return the envelope.

## Envelope (`canon/1`)

Defined in `packages/core/src/envelope.ts`. [Canonical envelope](ENVELOPE.md) lists every field, and explains how the format relates to the original brief.

- `payloadHash` is keccak256 of the RFC 8785 form of every field except `payloadHash` and `signature`.
- The EIP-712 message is `CanonicalPayload(bytes32 payloadHash, bytes32 nonce, string kind, uint64 issuedAt, uint64 expiresAt)` in the domain `{name: "CANON", version: "1", chainId}`. Times are Unix seconds.
- `request` is signed too, so an answer cannot be presented as the answer to a different question.
- The domain has no `verifyingContract`, so replacing the registry does not invalidate envelopes. `CanonRegistry.verifyPayload` checks the same signature onchain.
- JSON numbers may only be safe integers. Everything else is a decimal string, so no language loses precision.
- `valid` means authentic. `expired` and `freshness` are reported separately, because an old response is still genuine.

A caller can send its own nonce in `X-Canon-Nonce`, which proves the response was made for that request. Each such nonce works once. Clients can reject repeats with `ReplayGuard`.

## Three kinds of proof

| Proof | Shows | Does not show |
| --- | --- | --- |
| Signature | CANON produced exactly this response | That the source was right |
| Payment receipt | A USDG transfer paid for the call | Anything about the data |
| Checkpoint proof | The receipt is in a Merkle root committed onchain | That the data was right |

A checkpoint leaf is `keccak256(keccak256(abi.encode(payloadHash, nonce, signer, issuedAt, paymentTransaction)))`. A test vector is asserted in both Solidity and TypeScript.

## Payments

CANON uses the official `@x402/core` and `@x402/evm` packages, x402 version 2, the `exact` scheme, and EIP-3009 on USDG. Before taking any payment, the API checks onchain that USDG's `DOMAIN_SEPARATOR` matches the configuration and that `authorizationState` exists, and that the facilitator reports support for the network.

A payment becomes `paid` only when the transaction receipt contains both the exact `Transfer` and the `AuthorizationUsed` event for this authorization. A facilitator's claim is not enough. If a facilitator fails after submitting, the API looks for the settlement onchain. A caller can retry with the same authorization without paying twice.

Two facilitator modes:

- **Hosted**: `X402_FACILITATOR_URL`. No hosted facilitator has been tested on this chain; see [Readiness](READINESS.md).
- **Self-hosted**: `X402_FACILITATOR_PRIVATE_KEY`. The API runs the official facilitator code and pays gas. Run one API instance in this mode, or settlements from one wallet can collide on transaction nonces.

## Data sources

| Source | Notes |
| --- | --- |
| Documents | JSON, CSV, XML, RSS and Atom, inline or by URL. A column is converted only if every value agrees; otherwise it stays text with a warning |
| SEC EDGAR | Filings and XBRL facts. Needs `SEC_USER_AGENT` |
| Chainlink feeds | The feed's `description()` and the token's `symbol()` must match the requested ticker |
| Finnhub, Twelve Data | Each needs an API key |
| Uniswap v2, v3, v4 | Standard fee tiers. v4 pools with hooks or unusual parameters are not discovered. [Addresses](https://github.com/Uniswap/contracts/blob/main/deployments/4663.md) |
| Aero | Slipstream pools at every spacing the factory lists, and volatile pools. [Addresses](https://app.aero.xyz/docs/security/) |
| Ramses | v3 pools at the 9 spacings enabled on 2026-12-24, volatile classic pairs, and DLMM pools at their active bin. [Addresses](https://www.ramses.xyz/docs/contract-addresses) |

Stable-curve pools on Aero and Ramses are not read, because no such pool existed on Robinhood Chain to check a price formula against. Every DEX response states this coverage.

### DEX request

`GET /v1/dex/liquidity` and `canon_dex_liquidity` take the same inputs, from one schema (`dexInput`):

| Input | Required | Meaning |
| --- | --- | --- |
| `token` | Yes | Address of the token to price |
| `pair` | No | Address of the other token, in which the price is given. USDG if left out |
| `venue` | No | One exchange, or `all` (the default) |

`token` and `pair` are the names in the original specification. `pair` is a token address, not a pool address or a symbol: a pair can have many pools, and symbols are not unique. A pool address is refused with an explanation. USDG is the default because most callers want a dollar price. The signed `request` always states the pair that was used, and the result uses the same word: `data.pair` and `reserves.pair`.

An earlier version called this input `quote`. That name is refused, not ignored, so an old client gets an error instead of a USDG price it did not ask for.

Quotes state a `basis`. A Chainlink Stock Token price is `per_token`, and one token stands for `uiMultiplier` shares. Finnhub and Twelve Data prices are `per_share`. In `auto` mode, any skipped source is listed in the signed data.

If a source fails, the call returns an error. Nothing is substituted.

## Security

- **URL retrieval** accepts only https on the default port. The address is checked when the connection is made, so DNS rebinding cannot reach internal hosts. Redirects are checked again, and size and time are limited. With `OUTBOUND_USE_ENV_PROXY=true` the proxy resolves names, so it must block internal addresses.
- **XML** with a DTD is refused, which rules out entity attacks.
- **Rate limits** apply twice: by IP before any work, then by staking tier.
- **Priority**: at most `MAX_CONCURRENT_READS` reads run at once. When they are all busy, the highest tier goes next. Waiting 2 seconds counts as one tier, so nobody waits forever. A request turned away is not charged. The queue belongs to one API instance.
- **Stake cycling**: with no lock, one balance can be moved between wallets to give each a tier for up to 10 seconds, which is how long a tier is cached.
- **Logs** redact payment and access signatures, the RPC URL and provider keys.
- **Third-party text** in `data` can contain instructions aimed at an AI model. MCP and `llms.txt` tell agents to treat it as data.

Rate limit counters and the tier cache are held in memory, and so is the priority queue, so all three apply per API instance. [Running several API instances](DEPLOYMENT.md#running-several-api-instances) explains the effect and what shared handling needs.

## Contracts

- **CanonRegistry**: authorized oracle signers and Merkle checkpoints. A signer or the owner can commit. `verifyReceipt` recomputes a receipt's leaf onchain and checks it against a checkpoint; it proves inclusion, and stays true after a signer is rotated out. Two-step ownership.
- **CanonFeeVault**: receives USDG by plain transfer, which is how x402 pays. Anyone can trigger routing to the configured shares. The owner cannot withdraw USDG by any other path, but can change the shares. `totalFeesCollected` is everything routed plus the current balance, so x402 payments count as soon as they land. Any USDG sent there counts, because the contract cannot tell a payment from another transfer.
- **CanonStaking**: `getTier(user)` returns 0 to 3 from the current stake. Unstaking is immediate, with no lock or fee. No yield. The owner can change the thresholds but cannot move, freeze or delay a stake.

None of them can be upgraded or paused.

## Database

Drizzle with SQLite by default, or Postgres if `DATABASE_URL` starts with `postgres`. Each has its own migrations, which run at startup, and the storage tests run on both. Response contents are not stored.
