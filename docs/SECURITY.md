# Security findings

Findings from the security review of commit `a244437`, and what has been done about them. Nothing has been deployed.

**Fixed** means that a permanent regression test repeats the original attack and it no longer works. These tests run on local chains, and API tests also run on a real Postgres server. They do not show that CANON is safe on mainnet: there has been no external audit, load test or mainnet payment.

**Open** findings have a test too, in `apps/api/test/attacks`. It states the secure behaviour, and passes only while the attack still succeeds in the recorded way. When a finding is fixed, that test breaks and has to be turned into a normal one.

## Phase 1: launch blockers

| Finding | Status | What changed |
| --- | --- | --- |
| H1. A 457 KB document could exhaust the API's memory | Fixed | Documents are parsed in worker threads with a 512 MB heap each. An answer over 2 MB is refused before it is built |
| H2. Small documents could freeze the API for seconds | Fixed | The scanners now take time in proportion to the document. CSV is limited to 500 columns, as JSON was. A worker is stopped after 5 seconds |
| H3. A lost database connection ended the process | Fixed | Connection errors are handled, idle or in use. Queries and connections give up after 10 seconds |
| H4. A payer's contract wallet could burn the facilitator's gas | Fixed for self-hosted settlement | Gas is estimated first and capped by `X402_MAX_SETTLEMENT_GAS`. The limit is 1.25 times the estimate. After 3 failed transfers a payer is refused for an hour |
| H5. Anyone could set the signed DEX reference price | Fixed | `reference` needs two pools of some size that agree within 3%. Otherwise it is null, with a signed warning |
| M5. CANON forgot payments that could still be taken | Fixed | A genuine authorization stays on record until a finalized block shows that it cannot be spent. If it is taken without a response, a retry gets the response, or a refund falls due |
| M8. Payments were decided before the chain was final | Fixed | A payment is written off only by a finalized block. Served payments are checked again once finalized, and only then enter a checkpoint |

## Phase 2: API and payments

| Finding | Status |
| --- | --- |
| M1. One MCP request can carry 100 calls and count as one | Open |
| M2. A caller can escape rate limits by changing address within an IPv6 network | Open |
| M3. Looking up a receipt in a full checkpoint freezes the API | Open |
| M4. Slow websites hold up onchain reads | Open |
| M10. Two deployments that share `X402_PAY_TO` can both serve one payment | Open |
| M11. Restoring a backup allows a second response, or asks a payer to pay again | Open |
| M12. Turning payments off strands responses that were paid for | Open |
| M13. Payments that arrive together fail at first with self-hosted settlement | Open |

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

**H4**
- A contract can behave well in the estimate and badly in the transaction. Each such attempt still costs the wallet up to 1.25 times a normal transfer, until the payer is refused. An attacker with many contract wallets can repeat this, at a cost of their own that is not much different. Keep little ETH in the wallet and alert on its balance.
- The count of failures is kept in memory, per instance.
- Hosted facilitators carry their own gas risk, which CANON cannot limit.

**H5**
- A stranger who puts 1% of the largest pool's balance into a pool at another price can make the reference null. They cannot move it more than 3%, unless they hold 100 times the balance of every honest pool.
- If a pair has no honest pool, a stranger can create two that agree. A price from pools alone cannot rule that out, so compare it with `/v1/quote` where there is a feed.
- The price is taken at one block, so it is not a time-weighted average.

**M5 and M8**
- A payment that expired unused, was cancelled or was spent elsewhere is reported as undecided until a finalized block confirms it. On Robinhood Chain that took 18 minutes when measured. Until then the payer gets `PAYMENT_ERROR`, not a request to pay again.
- An authorization is tied to its first request, even if that request failed. For another request, sign another.
- Responses are still served about a second after payment, at `X402_CONFIRMATIONS`. If a reorganization later undoes the payment, the response has been delivered for nothing. The receipt then says `reversed`.
- Receipts of paid calls enter a checkpoint only once their payment is finalized.
- If the payment check fails and the payer signs a new payment, a facilitator could still submit the first. That becomes a refund that is due, which a person has to send.
- The RPC must support the `finalized` block tag. If it does not, payments are unavailable.
