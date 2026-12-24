# Security findings

Findings from the security review of commit `a244437`, and what has been done about them. Nothing has been deployed.

**Fixed** means that a permanent regression test repeats the original attack and it no longer works. These tests run on local chains, and API tests also run on a real Postgres server. They do not show that CANON is safe on mainnet: there has been no external audit, load test or mainnet payment.

**Open** findings have a test too, in `apps/api/test/attacks`. It states the secure behaviour, and passes only while the attack still succeeds in the recorded way. When a finding is fixed, that test breaks and has to be turned into a normal one.

## Phase 1: launch blockers

| Finding | Status | What changed |
| --- | --- | --- |
| H1. A 457 KB document could exhaust the API's memory | Fixed | Documents are parsed in worker threads with a 512 MB heap each. An answer over 2 MB is refused before it is built |
| H2. Small documents could freeze the API for seconds | Fixed | The scanners now take time in proportion to the document. CSV is limited to 500 columns, as JSON was. A worker is stopped after 5 seconds |
| H3. A lost database connection ended the process | Fixed | Connection errors are handled, idle or in use. Queries and connections give up after 10 seconds. The first version of this caused R1 |
| H4. A payer's contract wallet could burn the facilitator's gas | Fixed for self-hosted settlement | Gas is estimated first, and no settlement can use more than `X402_MAX_SETTLEMENT_GAS`. After 3 failed transfers a payer is refused for an hour. See [what a settlement can cost](#what-a-settlement-can-cost) |
| H5. Anyone could set the signed DEX reference price | Fixed | `reference` needs two pools of some size that agree within 3%. Otherwise it is null, with a signed warning |
| M5. CANON forgot payments that could still be taken | Fixed | A genuine authorization stays on record until a finalized block shows that it cannot be spent. If it is taken without a response, a retry gets the response, or a refund falls due |
| M8. Payments were decided before the chain was final | Fixed | A payment is written off only by a finalized block. Served payments are checked again once finalized, and only then enter a checkpoint |

## Phase 1.1: problems in the phase 1 fixes

A review of phase 1 at `e14abae` found these. Their tests are in `apps/api/test/attacks`, and failed before the fix.

| Finding | Status | What changed |
| --- | --- | --- |
| R1. After a query timed out in a Postgres transaction, later writes could be reported as done and then lost, or every connection used up until a restart | Fixed | A connection is used again only after the database confirmed the commit. Otherwise it is closed. The server stops slow queries before the client gives up |
| R2. Wallets without USDG could leave rows that CANON checked every 30 seconds | Fixed | A payment that is expired or not covered by the payer's balance is refused before it is stored. A payer can have more than 10 open only if it holds enough for all of them. An abandoned one is looked up once, when a finalized block can decide it |
| R3. After a reorganization, the envelope, receipt and checkpoint could name different transactions | Fixed | The receipt shows the real transaction and the one that was signed. A checkpoint leaf always says what the envelope says, and a receipt whose envelope is no longer true is left out, as `excluded` |
| R4. This page understated what a settlement can cost | Corrected | See [what a settlement can cost](#what-a-settlement-can-cost) |

## Phase 2: API and payments

| Finding | Status |
| --- | --- |
| M1. One MCP request can carry 100 calls and count as one | Fixed. Batches are refused before any work is done. The current MCP version has none |
| M2. A caller can escape rate limits by changing address within an IPv6 network | Fixed. An IPv6 /64 is one caller, a /48 together gets the top tier's limit, and a payer can always collect a response already paid for |
| M3. Looking up a receipt in a full checkpoint freezes the API | Fixed. The tree is built in small steps and kept, and only the needed columns are read. The same goes for making a checkpoint |
| M4. Slow websites hold up onchain reads | Fixed. Documents from websites have their own queue, with a limit for each caller |
| M10. Two deployments that share `X402_PAY_TO` can both serve one payment | Fixed. The payment nonce names the API address, the deployment and its epoch, and proves who holds the client's secret. Ordinary x402 clients no longer work |
| M11. Restoring a backup allows a second response, or asks a payer to pay again | Open |
| M12. Turning payments off strands responses that were paid for | Fixed. Payments on record are always recognised and finished, and nothing new is charged |
| M13. Payments that arrive together fail at first with self-hosted settlement | Fixed. Each settlement is saved with its own nonce before it is sent, sent again after a crash, and replaced at a higher fee if it gets stuck. A payment that is cancelled on its way counts as failed |

## Phase 3: integrity and operations

| Finding | Status |
| --- | --- |
| M6. A checkpoint key can prove receipts for another signer, and ownership can be given up for good | Open |
| M7. A signed envelope can be valid for any length of time | Open |
| M9. A checkpoint removed by a reorganization is not committed again | Open |
| M14. A caller's own document passes as a checked SEC filing | Open |
| L1. A rewritten signature is valid offchain and not onchain | Open |
| L2. Payments that cannot be resolved hold up the others | Fixed with M8: the one checked longest ago goes first |
| L3. An unrelated transfer can be recorded as a refund | Open |
| L4. Two processes can put the same receipts in two checkpoints | Open |
| L5. A failed database write puts a customer's response in the log | Open |
| L6. Production accepts plain `http` for the RPC and facilitator | Open |
| L7. A payment could be written off if a USDG upgrade changed its events | Open |

## Trade-offs and remaining risks in the fixed findings

**H1 and H2**
- Documents whose answer is larger than 2 MB, and CSV files with more than 500 columns, are now refused. A lower `limit` or fewer fields avoids it.
- Two documents are parsed at a time, and others wait up to 10 seconds. Two workers can use up to 1 GB of heap on top of the API's own, so allow for it.

**H3**
- Requests fail while the database is down. CANON does not queue them.
- If the connection is lost while a write is being confirmed, CANON reports a failure although the write may have happened. Payment steps can be repeated safely, and a retry finds the result. A caller's own `nonce` may count as used after such a failure.

**H4**
- A contract wallet whose transfers succeed can use gas up to the cap on every call, and is never refused, because it did pay. One whose transfers fail is refused after 3 failures, but those already under way when the third fails still cost gas. In one test, 20 calls at once cost 5 failed transfers.
- An attacker with many contract wallets can repeat either. Keep little ETH in the wallet and alert on its balance.
- The count of failures is kept in memory, per instance.
- Hosted facilitators carry their own gas risk, which CANON cannot limit.

#### What a settlement can cost

| | Gas |
| --- | --- |
| **Hard cap**, `X402_MAX_SETTLEMENT_GAS` | 250,000 by default |
| Typical, payer with an ordinary wallet | about 85,000. The first payment to an empty vault took 102,000 |
| Typical, payer with a simple contract wallet | about 87,000 |
| Contract wallet that wastes gas on purpose, below the cap | 207,000 in our test, and up to the cap |
| Contract wallet that would go over the cap | 0, because it is refused before anything is sent |

The figures below the cap were measured with the real USDG contract on a private copy of mainnet. The gas limit of each transaction is 1.25 times its own estimate, or the cap if that is lower. That is 1.25 times what this payer's transfer needs, not 1.25 times a typical one.

**The cap is in gas, not in ETH.** If the gas price rises, so does the cost of every settlement. Compare it with your prices before launch: at the gas price behind the deployment estimate in [Readiness](READINESS.md) and ETH at 1,566 USD, a typical settlement costs between 0.005 and 0.006 USD, which is more than the default price of 0.002 USDG for a wallet or transaction call. Lowering the cap limits waste but refuses contract wallets that need more.

**H5**
- A stranger who puts 1% of the largest pool's balance into a pool at another price can make the reference null. They cannot move it more than 3%, unless they hold 100 times the balance of every honest pool.
- If a pair has no honest pool, a stranger can create two that agree. A price from pools alone cannot rule that out, so compare it with `/v1/quote` where there is a feed.
- The price is taken at one block, so it is not a time-weighted average.

**M5 and M8**
- A payment that expired unused, was cancelled or was spent elsewhere is reported as undecided until a finalized block confirms it. On Robinhood Chain that took 18 minutes when measured. Until then the payer gets `PAYMENT_ERROR`, not a request to pay again.
- An authorization is tied to its first request, even if that request failed. For another request, sign another. If the first failure was that the payer held too little USDG, nothing was stored and it can be sent again.
- A payer with more than 10 open payments and too little USDG for all of them is refused until some expire, by default after 2 minutes. Payments already on record are not affected.
- CANON still stores one row for each payment by a funded wallet that it could not serve, until it is decided. An attacker with many funded wallets can add rows as fast as the rate limits allow (see M2), and each costs one later look at the chain.
- Responses are still served about a second after payment, at `X402_CONFIRMATIONS`. If a reorganization later undoes the payment, the response has been delivered for nothing. The receipt then says `reversed`.
- Receipts of paid calls enter a checkpoint only once their payment is finalized.
- CANON cannot recall a signed envelope. If a reorganization moves its payment, the envelope keeps naming a transaction that no longer exists, and only the receipt and `/v1/verify` say so. No corrected envelope is issued, and that receipt can never be proven onchain.
- If the payment check fails and the payer signs a new payment, a facilitator could still submit the first. That becomes a refund that is due, which a person has to send.
- The RPC must support the `finalized` block tag. If it does not, payments are unavailable.
