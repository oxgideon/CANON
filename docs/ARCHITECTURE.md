# Architecture

## A call from start to finish

REST routes and MCP tools both call `CanonService.call` (`apps/api/src/service.ts`):

1. Validate the input. Invalid requests are never asked for payment.
2. If payment is on, check the retrieval nonce, claim the x402 authorization in the database, and have the facilitator verify it.
3. Read the source and build the payload. Sign it once as a trial, and verify that as a client would. On failure, release the claim: nothing is charged.
4. Save the exact payload and its hash.
5. Submit the payment, then wait until the chain shows it at the required depth.
6. Sign the saved payload, and save the signed response together with its receipt.
7. Return the saved response.

A free call does steps 1 and 3, signs, records the receipt and returns.

## Envelope (`canon/2`)

[Canonical envelope](ENVELOPE.md) lists every field, the signing rules, and what a signature does and does not prove. The design choices behind it:

- `request` and `endpoint` are signed, so an answer cannot be presented as the answer to a different question.
- The payment is in the signed attestation, not in the payload. That is what lets the payload be fixed before the payment exists.
- The domain has no `verifyingContract`, so replacing the registry does not invalidate envelopes. `CanonRegistry.verifyAttestation` checks the same signature onchain.
- JSON numbers may only be safe integers. Everything else is a decimal string, so no language loses precision.
- `valid` means authentic. `expired` and `staleNow` are reported separately, because an old response is still genuine.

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

A facilitator's word is not enough in either direction. Only the chain decides whether a payment happened, at a depth of `X402_CONFIRMATIONS` blocks (10 by default, a little over a second). That is enough to serve a response, and not to decide for good: only a finalized block can say that a payment will never happen, or that one already served is beyond a reorganization.

### Which transfer paid for which response

One transaction can hold many authorizations and transfers. `matchPayment` in `packages/core/src/chain/payment.ts` accepts one only if all of these hold:

- USDG emitted exactly one `AuthorizationUsed` with this payer and this authorization nonce.
- The transfer belongs to that authorization: it is the first USDG transfer after the event, and comes before the next authorization.
- The transfer's sender, recipient and amount are the payer, `X402_PAY_TO` and the price.

Event order only decides which transfer belongs to the authorization. It is never enough alone, because all four values must match as well. Anything else is refused, even if some other transfer in the transaction has the right amount.

### Why one authorization cannot unlock two responses

1. USDG accepts each payer and nonce once, so an authorization makes at most one transfer.
2. `authorization_key` (network, token, payer, nonce) is unique in the database, so an authorization has at most one payment row.
3. A payment row stores one request hash and one payload, both fixed before settlement. Every step changes the row only from the state it expects, so the first payload, transfer and signature saved are the only ones.
4. `calls.payment_id` is unique, so a payment has at most one receipt.
5. `(transaction_hash, transfer_log_index)` is unique, so two payments cannot share a transfer.

Steps 2 to 5 are database constraints or conditional updates, so they hold across crashes, concurrent requests and API instances that share a database. They do not hold across separate databases: two CANON deployments with the same `X402_PAY_TO` could each accept the same authorization. Give each its own address.

### Payment states

| State | Meaning | What a retry does |
| --- | --- | --- |
| `claimed` | Seen and genuine. No payload yet | Reads the source. If the payment was taken meanwhile, it is not taken again |
| `prepared` | Exact payload saved | Settles, then signs the saved payload |
| `settling` | May have been submitted | Asks the chain first, and submits again only if the authorization is unspent |
| `settled` | Paid and confirmed | Signs the saved payload |
| `signed` | Response saved | Returns the saved response |
| `void` | A finalized block shows that it can never pay: expired, cancelled or spent on something else | 402, asking for a new payment |
| `refund_due`, `refunded` | Paid but never signed; see [Refunds](DEPLOYMENT.md#refunds) | 410 |
| `reversed` | Response delivered, but a reorganization undid the payment | 410 |

A payment is stored only if it could be taken: not expired, and covered by the payer's USDG. A payer can have more than 10 open only if it holds enough for all of them. One that was already taken is stored in any case.

Sources are read only in `claimed`. From `prepared` on, nothing is read or rebuilt. CANON never forgets an authorization that can still be spent, even if the request failed, because the facilitator has seen it and could submit it. Every 30 seconds the API checks these against the chain, without submitting anything:

- Interrupted payments become `settled`, or `void` once a finalized block allows it. A `claimed` payment is left to its payer until a finalized block is past its expiry. Then it is looked up once, and removed if it was not taken, or becomes `refund_due` if it was.
- Payments that were counted are checked again when their block is finalized, which sets `finalized_at`. A receipt reports this as `payment.final`. If a payment is gone and has expired, its row becomes `void`, or `reversed` if the response was delivered.
- If a reorganization moved a payment to another transaction before it was signed for, the response is signed for the new one. If after, the envelope cannot change: `payment.transactionHash` in the receipt is the real transaction, and `payment.signedTransactionHash` the one that the envelope names.
- Receipts of paid calls enter a checkpoint only after `finalized_at`. A leaf always says what the envelope says, so one whose payment was moved or undone is left out for good. Its `checkpointProof.status` is `excluded`, with a reason.

### Retrieving a paid response

Every paid request needs a retrieval nonce: a random 32-byte secret made by the client, in `X-Canon-Retrieval-Nonce` or, over MCP, `_meta["canon/retrieval-nonce"]`. A payment's payer, nonce and signature are public once it settles, so they cannot show who is asking.

- Without a valid one, a paid request gets a 400 before anything is claimed or charged.
- CANON stores only `keccak256` over the authorization, the request and the nonce. The nonce itself is never stored, logged, or put in a response or receipt.
- A retry must repeat the payment, the request and the nonce. Otherwise it gets a 403, which does not say what differed or what state the payment is in.
- The same request over REST and MCP counts as the same, so either can fetch the response.

A client that signs a new payment for each retry, as generic x402 wrappers do, can pay twice. Sign once and repeat the request.

### Retention

| What | Kept |
| --- | --- |
| Signed response | Until its `expiresAt` (`ENVELOPE_TTL_SECONDS` after signing), then deleted within about 30 seconds. Retries get `RESPONSE_EXPIRED` |
| Saved payload | Until it is signed. If nobody collects it, 30 days from confirmation, then deleted and a refund becomes due |
| Payment row and receipt | Indefinitely, without response content |

Two facilitator modes:

- **Hosted**: `X402_FACILITATOR_URL`. No hosted facilitator has been tested on this chain; see [Readiness](READINESS.md).
- **Self-hosted**: `X402_FACILITATOR_PRIVATE_KEY`. The API runs the official facilitator code and pays gas. Run one API instance in this mode, or settlements from one wallet can collide on transaction nonces.

## Data sources

| Source | Notes |
| --- | --- |
| Documents | JSON, CSV, XML, RSS and Atom, inline or by URL. A column is converted only if every value agrees; otherwise it stays text with a warning. Parsed in worker threads with memory and time limits. At most 500 fields and 2 MB of output |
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

Quotes state a `basis`. A Chainlink Stock Token price is `per_token`, and one token stands for `uiMultiplier` shares. Finnhub and Twelve Data prices are `per_share`. In `auto` mode, any skipped source is listed in the signed `validation.warnings`.

If a source fails, the call returns an error. Nothing is substituted.

## Security

- **URL retrieval** accepts only https on the default port. The address is checked when the connection is made, so DNS rebinding cannot reach internal hosts. Redirects are checked again, and size and time are limited. With `OUTBOUND_USE_ENV_PROXY=true` the proxy resolves names, so it must block internal addresses.
- **XML** with a DTD is refused, which rules out entity attacks.
- **Rate limits** apply twice: by IP before any work, then by staking tier.
- **Priority**: at most `MAX_CONCURRENT_READS` reads run at once. When they are all busy, the highest tier goes next. Waiting 2 seconds counts as one tier, so nobody waits forever. A request turned away is not charged. The queue belongs to one API instance.
- **Stake cycling**: with no lock, one balance can be moved between wallets to give each a tier for up to 10 seconds, which is how long a tier is cached.
- **Logs** redact payment and access signatures, retrieval nonces, the RPC URL and provider keys.
- **Third-party text** in `data` can contain instructions aimed at an AI model. MCP and `llms.txt` tell agents to treat it as data.

Rate limit counters and the tier cache are held in memory, and so is the priority queue, so all three apply per API instance. [Running several API instances](DEPLOYMENT.md#running-several-api-instances) explains the effect and what shared handling needs.

## Contracts

- **CanonRegistry**: authorized oracle signers and Merkle checkpoints. A signer or the owner can commit. `verifyReceipt` recomputes a receipt's leaf onchain and checks it against a checkpoint; it proves inclusion, and stays true after a signer is rotated out. Two-step ownership.
- **CanonFeeVault**: receives USDG by plain transfer, which is how x402 pays. Anyone can trigger routing to the configured shares. The owner cannot withdraw USDG by any other path, but can change the shares. `totalFeesCollected` is everything routed plus the current balance, so x402 payments count as soon as they land. Any USDG sent there counts, because the contract cannot tell a payment from another transfer.
- **CanonStaking**: `getTier(user)` returns 0 to 3 from the current stake. Unstaking is immediate, with no lock or fee. No yield. The owner can change the thresholds but cannot move, freeze or delay a stake.

None of them can be upgraded or paused.

## Database

Drizzle with SQLite by default, or Postgres if `DATABASE_URL` starts with `postgres`. Each has its own migrations, which run at startup, and the storage tests run on both. Contents of free responses are not stored. Paid ones are stored as plain text for as long as [Retention](#retention) says.
