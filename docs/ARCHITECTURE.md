# Architecture

## A call from start to finish

REST routes and MCP tools both call `CanonService.call` (`apps/api/src/service.ts`):

1. Validate the input. Invalid requests are never asked for payment.
2. If payment is on, check the retrieval nonce, claim the x402 authorization in the database, and have the facilitator verify it. [The witness](#the-witness) records it before anyone can charge it.
3. Read the source and build the payload. Sign it once as a trial, and verify that as a client would. On failure, release the claim and do not submit the payment.
4. Save the exact payload and its hash.
5. Submit the payment, then wait until the chain shows it at the required depth.
6. Sign the saved payload, have the witness record that this exact response is the one outcome of the payment, and save it together with its receipt.
7. Have both [keepers](#the-keepers) record the same outcome, and wait until it is in the public register.
8. Return the saved response, with what they signed.

A free call does steps 1 and 3, signs, records the receipt and returns.

## Envelope (`canon/3`)

[Canonical envelope](ENVELOPE.md) lists every field, the signing rules, and what a signature does and does not prove. The design choices behind it:

- `request` and `endpoint` are signed, so an answer cannot be presented as the answer to a different question.
- The payment is in the signed attestation, not in the payload. That is what lets the payload be fixed before the payment exists.
- The domain has no `verifyingContract`, so replacing the registry does not invalidate envelopes. The registry's own `verifyAttestation` knows only `canon/2`, and cannot check `canon/3`.
- JSON numbers may only be safe integers. Everything else is a decimal string, so no language loses precision.
- For a free response `valid` means authentic. A paid one is `valid` only with what the keepers and the register say, and with the payment on the chain. `expired` and `staleNow` are reported separately, because an old response is still genuine.

A caller can send its own nonce in `X-Canon-Nonce`, which proves the response was made for that request. Each such nonce works once. Clients can reject repeats with `ReplayGuard`.

## Three kinds of proof

| Proof | Shows | Does not show |
| --- | --- | --- |
| Signature | The holder of CANON's key signed exactly this response | That the source was right, or that anyone paid |
| `release`, checked with your own RPC | The call was paid for, and this response is the payment's one outcome | That the source was right |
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

Steps 2 to 5 are database constraints or conditional updates, so they hold across crashes, concurrent requests and API instances that share a database. Two things need more than that:

- **Another deployment** with the same `X402_PAY_TO` has another database. So the payment nonce is not random: it is a hash over the API's address, the deployment's id, its current epoch, and the client's secret. A payment made for one deployment is refused by every other, before anything is charged. `paymentNonce` in `packages/core/src/chain/x402.ts` defines it, and `createCanonPayment` in `@canon/core/pay` makes such a payment. Ordinary x402 clients choose a random nonce, so they are refused without a charge.
- **A database that goes back in time**, through a restore or a failover, forgets what it decided. [The witness](#the-witness) is for that.

## The witness

The witness is a second, small Postgres database at another provider account. It holds the one final decision about each payment: `response`, with the hash of the exact signed bytes, `refund`, or `void`. CANON sends a paid response only after the witness has recorded it, on its standby too. The rules are in `apps/api/witness`, as functions: the API's login cannot reach the tables. `schema.sql` is version 1 and never changes. Each later version is a file in `upgrades`, with its undoing in `downgrades`, so a new witness and an upgraded one are the same.

`register` records the payment before anyone can charge it. Afterwards the API proposes an outcome, and [the payment checker](#the-payment-checker) confirms it before the response is sent. The first decision stands, whoever asks again.

| Rule | What it prevents |
| --- | --- |
| Every change states the hash of the whole history before it | A witness restored to an earlier state, even without a restart, refuses the running API |
| The API keeps a copy of the history in its own database, and compares all of it at each start | One of the two databases going back unnoticed |
| Each start of the API begins a new random epoch, and only a payment that names the current one may be new | An old payment passing for a new one after both databases lost it |
| Whatever was undecided at a start is held, until two operators confirm that nothing was lost. Nothing is decided about a held payment, `void` included | A second outcome for a payment whose decision was lost, and a hold that the API ends by itself |
| Every decision needs a proposal by the API or two operators, **and** the payment checker's confirmation, which needs a fact on record that the checker found on the chain | An API or a checker that was taken over, and decides alone |
| A fact is never changed, and one that contradicts another is refused | A second look that says what somebody would rather have seen |
| A refund is decided only after two operators gave up the response, or 30 days after the payment was registered, by the witness's clock | An API or a primary database that calls a refund due while the payer can still collect the response |
| One operator can stop everything, and can do nothing else alone. Going on, and putting records back, takes two, for exactly the history that both looked at | One login that brings in decisions which were never made |
| What two operators approve is one message that both signed, about this deployment, history and list, once, within the hour. The API checks each signature itself, and stops for good at the first that is not valid | A stolen login, or a changed witness, that approves something |
| The API and the checker each sign every entry that they add, with a key that operators approved, over the entry's place, the hash of all before it, and the time. Every start and every command checks all of it, and an import needs their signatures too | A changed witness, or two operators with their keys, that make up what the API or the checker is said to have done |
| Vaults, tokens, prices, the refund wallet and the operators themselves are on a list that two operators change together, and the API trusts only what follows from the one in its settings | One person, or whoever owns the witness, moving money or letting in an operator |
| One instance has the right to decide, for 10 seconds at a time. Any longer pause, or a jump of its clock, makes it start again | Two instances, or one woken from a saved copy, deciding apart from each other |
| An epoch is started only for an API that names the witness's version. An upgrade ends the current epoch, and counts as a restart | Software of another version recording something that this one does not understand |
| The primary database remembers which witness it was used with | Another witness, which would give refunds other nonces |
| A payment that was taken before it was registered gets a record only from the checker, with evidence from a finalized block on which its two RPC providers agree. It is held, and only `release` frees it | A payment that nobody may decide about, or one that is decided on the word of a single provider |
| No change without a synchronous standby. A restart or promotion of the witness stops it until operators confirm | A decision lost in a failover |

If the network to the witness fails, paid calls stop, and go on when it returns. If the histories disagree, paid calls stop until operators act. A held payment is answered with `PAYMENT_HELD` (409), and gets neither a response nor a refund by itself.

**What it cannot do.** It knows keys, and not people: see [Operators](DEPLOYMENT.md#operators). If the witness and the primary database both go back to before the same decision, no software can tell. Then the operators' `freeze` and `import` hold everything undecided, and refuse every authorization that could have been made before. A wrong confirmation by two operators can still allow a second outcome. Entries are added one at a time, and a paid call takes about five of them, by two programs. So the distance to the witness limits paid calls, and how far has not been measured.

### The payment checker

`apps/checker` is a program of its own, with its own login to the witness, its own key and two RPC providers of its own. The API cannot decide anything without it, and it cannot decide anything without a proposal by the API or by two operators. It believes nothing that it did not check: it reads the whole history, checks each signature in it, and looks for the payment on the chain by itself.

It records **facts**, and completes what is proposed if the facts allow it:

| Fact | When | What it allows |
| --- | --- | --- |
| `paid_seen` | Both providers have the transfer, with `X402_CONFIRMATIONS` | A response, if recipient and amount are what was agreed |
| `paid_final` | A finalized block has it. The recipient and the amount are those of the chain, whatever the API registered | A response, or a refund |
| `never_paid_final` | See below | Only `void` |
| `refund_paid_final` | A refund that two operators approved is in a finalized block | Nothing. It ends the case |

For a response the checker also gets its text. It must have the hash that was proposed, be signed with the key for paid responses, name this payment and its transaction, and the amount must be a price of that endpoint that two operators approved. So a stolen API key cannot turn an unpaid or underpaid call into a decided response.

**A payment is void** only if both providers name the same finalized block and the same later one by their hashes, USDG has the code that was reviewed, and one of these is so:

| What the chain has | |
| --- | --- |
| Not used, and a finalized block is past its expiry | Block times never go back, so every later block is too late. As the API could have registered a false expiry, the checker waits until 960 seconds after the registration at least |
| Cancelled, in a finalized block | |
| Used for a transfer to somebody else, in a finalized block | If the money went to a vault of CANON's in another amount, that is a payment and not void |

Whatever is not certain waits: a provider that does not answer, two that contradict each other, or a payment that is not final. The checker looks again by itself, and the operators cannot overrule it. A cancellation that is found only long after the expiry stays open if its event is too far back to be found.

| What fails | What happens |
| --- | --- |
| The checker is gone | Nobody new is charged. Payments that were made wait, and are answered when it is back |
| The API is gone or stolen | Operators `freeze`. Two of them release a payment and give up its response, the checker confirms that it was paid, and a refund is due |
| The API registered something false | The facts are those of the chain. No response is confirmed for other terms, and what came in can be refunded |
| The checker is stolen, with its key | It can confirm only what is proposed. It can state a false fact about a payment, which nobody can change afterwards. `operator audit` compares every decision with the chain, and finds a false one **afterwards** |
| **The API and the checker are both stolen**, with their keys | They can decide falsely. They can release no held payment and approve no refund, because that takes two operators. The [keepers](#the-keepers) and every client look for the payment themselves, so an unpaid response still does not count |
| The witness goes back in time | The checker stops for good, like the API |

### The keepers

`apps/keeper` is the last step before a paid response counts. Two of them run apart from each other and from everything else, each with its own database, key and RPC provider. They exist because everything above is CANON's: whoever holds the API and the checker, or puts both databases back, could otherwise sell what nobody paid for, or decide twice.

```
API signs a proposal → checker looks and confirms → keeper 1 looks, records and signs
    → keeper 2 looks, records the same and signs → public register → the payer gets the response
```

Each keeper has a **journal**: a chain of entries in which one payment has one outcome, `response` or `refund`, for ever. The first keeper decides the order. The second one takes over nothing unchecked: it checks every signature and looks for the payment at its own provider. Its table refuses a second outcome too, and the service's login can change and delete nothing.

| Rule | What it prevents |
| --- | --- |
| A keeper checks the signatures of the API and the checker, **and** finds one exact transfer: this nonce, this payer, a vault and a price that two operators approved | An API and a checker that were both taken over, and sell what was not paid for |
| A refund goes on record only with the signatures of two operators, and only if there is no response. The tools prepare no refund that is not on record at both keepers and in the register | A response and a refund for the same payment |
| Every outcome goes into the **public register**, and the first entry counts. The keepers compare it with their own records at each start and before they sign. If one is missing, they stop | Both databases of CANON's and both keepers going back to an earlier state, unnoticed |
| The checker compares the keepers with the witness, and signs how far they were | Keepers and witness that drift apart |
| Every message names the chain, the deployment, its purpose, a one-time number and its time | A signature that is used for something else |
| The text is encrypted with the payer's retrieval nonce | A keeper that reads responses, or gives them to somebody else |
| Whoever paid can show both keepers a text that nobody can open, by giving its secret away. Then a refund can go on record | A payer who got nothing readable, and can never get anything else |
| Going on after a stop takes two operators **and** the checker, about exactly these positions and outcomes | Somebody who puts records back, and lets the keepers forget the rest |
| Nobody new is charged unless both keepers answer | A payment whose response cannot be released |

**The public register** is a `CanonRegistry` of its own, with the code that is in this repository. It numbers each entry and takes the same root only once. Responses go in together, up to 200 at a time, and each refund alone, under a root that there can be only once. What an entry is about follows the call, so everyone can read it from the chain, and it shows tags instead of payers. The publisher's key pays the gas and has no other power: with a stolen one, somebody can stop everything and make nothing count.

| What fails | What happens |
| --- | --- |
| One keeper, or the register | Nobody new is charged. Payments that were made wait, and are answered later |
| One keeper goes back in time | It takes over from the other what it lost |
| Both go back | They see in the register what they lost, and stop. The register shows **which** payment had an outcome, and not the text. If both lost it, that payment can get no second outcome. The payer's own copy stays valid |
| A reorganization takes an entry out of the register | The first keeper reads the register again and puts it in again. The payer repeats the request, or asks the keepers, and gets the same response with its new place |
| The API, the checker and CANON's databases are gone | The payer gets the text from the keepers with `recoverResponse` |
| The witness and the primary database lost a decision that the keepers have | The checker stops the keepers. After operators looked, the API gets the same response back from them, and the checker confirms no other |

**What they cannot do.** They look at the payment, and not at the data. If both use providers that lie, they believe them; the client's own provider is then the last check. Two keepers under one administrator are one. And a register protects only if CANON cannot turn its chain back. **So far there has been only a local chain, and that shows the logic and not the protection.**

### Payment states

| State | Meaning | What a retry does |
| --- | --- | --- |
| `claimed` | Seen and genuine. No payload yet | Reads the source. If the payment was taken meanwhile, it is not taken again |
| `prepared` | Exact payload saved | Settles, then signs the saved payload |
| `settling` | May have been submitted | Asks the chain first, and submits again only if the authorization is unspent |
| `settled` | Paid and confirmed | Signs the saved payload |
| `signed` | Response saved | Returns the saved response |
| `paid_otherwise` | A finalized block shows that the authorization sent CANON another amount than was agreed. Money came in, so it is not void, and nothing is delivered or decided | 409, with `payment.status` `charged_final` |
| `void` | A finalized block shows that it can never pay: expired, cancelled or spent on something else | 402, asking for a new payment, with `payment.status` `never_charged_final` |
| `refund_due`, `refunded` | Paid, and the witness decided that no response will be delivered; see [Refunds](DEPLOYMENT.md#refunds) | 410 |
| `reversed` | Response delivered, but a reorganization undid the payment | 410 |

A payment is stored only if it could be taken: not expired, and covered by the payer's USDG. A payer can have more than 10 open only if it holds enough for all of them. One that was already taken is stored in any case.

Sources are read in `claimed`, and once more if the saved data has grown too old to be signed by the time the payment is confirmed, so nobody pays for a response that has already expired. Once the witness has decided on a response, nothing is read or signed again. CANON never forgets an authorization that can still be spent, even if the request failed, because the facilitator has seen it and could submit it. Every 30 seconds the API checks these against the chain, without submitting anything:

- Interrupted payments become `settled`, or `void` once a finalized block allows it. A `claimed` payment is left to its payer until a finalized block is past its expiry. Then it is looked up once, and removed if it was not taken, or becomes `refund_due` if it was.
- Payments that were counted are checked again when their block is finalized, which sets `finalized_at`. A receipt reports this as `payment.final`. If a payment is gone and has expired, its row becomes `void`, or `reversed` if the response was delivered.
- If a reorganization moved a payment to another transaction before it was signed for, the response is signed for the new one. If after, the envelope cannot change: `payment.transactionHash` in the receipt is the real transaction, and `payment.signedTransactionHash` the one that the envelope names. `payment.correction` is the attestation signed again for the real one; see [What the signature proves](ENVELOPE.md#what-the-signature-proves).
- Receipts of paid calls enter a checkpoint only after `finalized_at`. A leaf says what the envelope says, or its correction if there is one. A receipt whose payment was undone is left out for good. Its `checkpointProof.status` is `excluded`, with a reason.

### Retrieving a paid response

Every paid request needs a retrieval nonce: a random 32-byte secret made by the client, in `X-Canon-Retrieval-Nonce` or, over MCP, `_meta["canon/retrieval-nonce"]`. A payment's payer, nonce and signature are public once it settles, so they cannot show who is asking.

- Without a valid one, a paid request gets a 400 before anything is claimed or submitted.
- CANON stores only `keccak256` over the authorization, the request and the nonce. The nonce itself is never stored, logged, or put in a response or receipt.
- A retry must repeat the payment, the request and the nonce. Otherwise it gets a 403, which does not say what differed or what state the payment is in. Its `payment.status` is always `may_be_charged`.
- The same request over REST and MCP counts as the same, so either can fetch the response.

A client that signs a new payment for each retry, as generic x402 wrappers do, can pay twice. Sign once and repeat the request.

### What errors say about a payment

A failure says nothing about whether a payment was charged: the witness can be lost right after a settlement, or the queue can be full for a retry. So an error text only says what went wrong. What became of the payment is looked up on the chain when the error is sent, in `PaymentGate.stateOf`, and put into words only in `payment-state.ts`. It goes into the text and into the field `payment`, over REST and MCP:

| `payment.status` | When |
| --- | --- |
| `not_submitted` | The chain shows it unused, and CANON has not submitted it. Whoever holds it still can |
| `may_be_charged` | It was submitted and has not arrived, its failure is not final, it could not be looked up within 3 seconds, or the request does not prove to come from the payer |
| `charged_not_final`, `charged_final` | The transfer is on the chain, before or after its block was finalized |
| `never_charged_final` | A finalized block shows that it can never pay |

A request over the rate limit is not looked up, so that it stays cheap. It gets `may_be_charged`, and the text says that nothing was checked.

A 402 to a request that holds a payment asks for a second one. It is sent only if the first can never be charged, or if CANON has not taken it on record or shown it to a facilitator. Otherwise the answer is a `PAYMENT_ERROR`.

The website keeps every payment in the browser's storage, each in an entry of its own, from before it is sent until there is a response or its status is `never_charged_final`. Otherwise only the visitor can remove it.

### Retention

| What | Kept |
| --- | --- |
| Signed response | 30 days from signing, so that a payer who lost the answer gets the same bytes again. Its attestation expires long before (`ENVELOPE_TTL_SECONDS`): then it is authentic and old, and `verifyCanonicalEnvelope` reports it as `expired`. After 30 days retries get `RESPONSE_EXPIRED` |
| Saved payload | Until it is signed. If nobody collects it, 30 days from confirmation. Then the witness decides on a refund, and it is deleted |
| Payment row and receipt | Indefinitely, without response content |

Two facilitator modes:

- **Hosted**: `X402_FACILITATOR_URL`. No hosted facilitator has been tested on this chain; see [Readiness](READINESS.md).
- **Self-hosted**: `X402_FACILITATOR_PRIVATE_KEY`. The API runs the official facilitator code and pays gas. Each settlement is saved with its own transaction nonce before it is sent. After a crash the same transaction is sent again, and one that is stuck is replaced at a higher fee. The wallet must do nothing else.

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
- **Rate limits** apply twice: by IP before any work, then by staking tier. An IPv6 /64 counts as one caller, and a /48 together gets the limit of the top tier. `SHARED_IPV6_RANGES` is for hosts that split a /64 between customers, and is empty by default.
- **Priority**: at most `MAX_CONCURRENT_READS` reads run at once. When they are all busy, the highest tier goes next. Waiting 2 seconds counts as one tier, so nobody waits forever. A request turned away is told what became of its payment, if it holds one. Websites have a queue of their own, and so do the SEC, Finnhub and Twelve Data, each with a limit for one caller. A quote that falls back from one source to the next gives up one slot before it waits for another. All queues belong to one API instance.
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

Drizzle with SQLite by default, or Postgres if `DATABASE_URL` starts with `postgres`. Each has its own migrations, which run at startup, and the storage tests run on both. Contents of free responses are not stored. Paid ones are stored as plain text for as long as [Retention](#retention) says. The keepers keep them encrypted, and for good.
