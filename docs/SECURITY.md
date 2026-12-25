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
| R3. After a reorganization, the envelope, receipt and checkpoint could name different transactions | Fixed | The receipt shows the real transaction and the one that was signed. Once the payment is final, CANON signs a corrected attestation, which anyone can check with `verifyCorrection`, and the checkpoint uses it. A receipt whose payment was undone is left out, as `excluded` |
| R4. This page understated what a settlement can cost | Corrected | See [what a settlement can cost](#what-a-settlement-can-cost) |

## Phase 2: API and payments

| Finding | Status |
| --- | --- |
| M1. One MCP request can carry 100 calls and count as one | Fixed. Batches are refused before any work is done. The current MCP version has none |
| M2. A caller can escape rate limits by changing address within an IPv6 network | Fixed. An IPv6 /64 is one caller, a /48 together gets the top tier's limit, and a payer can always collect a response already paid for |
| M3. Looking up a receipt in a full checkpoint freezes the API | Fixed. The tree is built in small steps and kept, and only the needed columns are read. The same goes for making a checkpoint |
| M4. Slow websites hold up onchain reads | Fixed. Documents from websites have their own queue, with a limit for each caller |
| M10. Two deployments that share `X402_PAY_TO` can both serve one payment. Settled payments are public, so a stranger could also use somebody else's at the second deployment | Fixed. The payment nonce names the API address, the deployment and its epoch, and proves who holds the client's secret. Ordinary x402 clients no longer work |
| M11. Restoring a backup allows a second response, or asks a payer to pay again. With the real rules of USDG, the restored API even sold a second response for a spent payment without noticing | Fixed within limits. [The witness](ARCHITECTURE.md#the-witness), a database at another provider, records each final decision before a response is sent. A loss in either database stops paid calls. See [the limits](#what-the-phase-2-fixes-do-not-cover) |
| M12. Turning payments off strands responses that were paid for | Fixed. Payments on record are always recognised and finished, and nothing new is charged |
| M13. Payments that arrive together fail at first with self-hosted settlement | Fixed. Each settlement is saved with its own nonce before it is sent, sent again after a crash, and replaced at a higher fee if it gets stuck. A payment that is cancelled on its way counts as failed |

## Phase 2.1: problems found in the review of phase 2

These are named as in that review, so its H1 is not the H1 of phase 1.

| Finding | Status |
| --- | --- |
| H1. A made-up payment header opened the way past the rate limits on every metered route and tool | Fixed. Over the limit, a request is let through only if its payment is on record with the same signature, its secret is the payer's, and it asks for exactly what was paid for. Routes and tools that nobody pays for have no exception at all |
| M-1. The SEC, Finnhub and Twelve Data were still asked in the slots meant for the chain, so a slow one held up onchain reads | Fixed. Each has a queue of its own, with a limit for each caller. No request holds two slots at once |
| M-2a. Errors said that a payment was not charged without looking, even right after a charge. The website then deleted the payment and its secret | Fixed. What became of a payment is looked up on the chain for every error, and sent as `payment`. Only a finalized block can rule a charge out. The website keeps each payment until there is a response or a charge is ruled out. See [What errors say about a payment](ARCHITECTURE.md#what-errors-say-about-a-payment) |

## Phase 2.3: operators, step by step

| Finding | Status |
| --- | --- |
| Two logins were all that two operators needed, so whoever stole or held both could approve anything. The witness's owner could write approvals too | Each approval needs the signatures of two enrolled keys, which the API and every command check for themselves. That the keys belong to two people is **still open** (M-3). See [Operators](DEPLOYMENT.md#operators) |
| Whoever owned the witness could write entries that the API was said to have made, with hashes that added up. Two operators could import decisions that never were | The API and the payment checker sign each entry with keys of their own, and nothing after the first list with those keys counts without them. Entries from before stay unsigned. A history that is cut off at its end is not found this way. See [The signed history](DEPLOYMENT.md#the-signed-history) |
| An API that was taken over could decide anything: a response without a payment, a void for a payment that was made, a refund for one that never was | It can only propose. The [payment checker](ARCHITECTURE.md#the-payment-checker) looks for the payment by itself, and completes only what the chain shows. **If both are taken over, they can still decide falsely.** But then no response counts, because the keepers and the client look for the payment themselves |
| One signature was all that a client had to go by, so an API with its key could sell anything, and old responses looked like proof of payment | A paid response needs four signatures, an entry in a [public register](ARCHITECTURE.md#the-keepers), and the payment on the client's own view of the chain. `canon/2` is a record and proves no payment |
| If the witness and the primary database went back together, nothing could tell | Two keepers and the public register show what was lost, and stop. **On a local chain only.** M11 stays open until a register that CANON cannot turn back is in use, and the recovery has been rehearsed |
| One key signed paid and free responses | Fixed. Each has its own |
| A decision that an API made up was never found, and a payment falsely called void could not be refunded | `operator audit` compares every decision with the chain. It finds a false one afterwards, and prevents none |
| Vaults and the refund wallet came from each operator's own settings | Fixed. They are on the list that two operators signed |
| The API could end a hold by calling the payment void, which the witness cannot check | Fixed. It takes two operators and the payment checker |
| One operator could give up a response, and the API could call a refund due at any time | Fixed. The witness wants two operators, or 30 days by its own clock, and the payment checker's confirmation that it was paid |
| The refund commands took the payer, the amount and `refunded` from the primary database | Fixed. They look for the payment on the chain through the operator's own provider, by its key at the witness, before each step. See [Refunds](DEPLOYMENT.md#refunds) |
| An authorization that sent another amount to the vault was reported as never charged | Fixed. It is `paid_otherwise`, and stays on the operators' list. Two operators can make what came in due for a refund |
| A payer whose answer was lost could fetch it for only 5 minutes, and had paid for nothing after that | Fixed. It is kept for 30 days |
| Clients took the payee from the API, and the website the token and price too | Fixed. All of it comes from the client's own configuration |

## Phase 2.2: the witness and payment recovery

| Finding | Status |
| --- | --- |
| The witness had no version and no way to upgrade it. An API of another release could have written to it, and reinstalling it would have lost every decision and the protection against a second refund | Fixed. Upgrades keep every record, or undo themselves, and an API of another version can change nothing. See [Upgrading the witness](DEPLOYMENT.md#upgrading-the-witness) |
| M-2b. A payment that was taken although CANON stopped before the witness knew of it stayed settled for ever: no response, no refund, and on no list | Fixed. With proof from two RPC providers it is registered late, and held until two operators release it. See [Late registration](DEPLOYMENT.md#late-registration) and [its limits](#late-registration) |
| M-3. One operator's `quarantine` could put back a decision that was never made. And two logins need not be two people | The first part is fixed: `quarantine` is gone, one login can only stop things, and putting records back takes two. **The second part is open.** See [What still depends on trusting operators](#what-still-depends-on-trusting-operators) |
| M11. Both databases go back to before the same decision | **Open, and blocks a launch on mainnet** |

## Phase 3: integrity and operations

| Finding | Status |
| --- | --- |
| M6. A checkpoint key can prove receipts for another signer, and ownership can be given up for good | Open |
| M7. A signed envelope can be valid for any length of time | Open |
| M9. A checkpoint removed by a reorganization is not committed again | Open |
| M14. A caller's own document passes as a checked SEC filing | Open |
| L1. A rewritten signature is valid offchain and not onchain | Open |
| L2. Payments that cannot be resolved hold up the others | Fixed with M8: the one checked longest ago goes first |
| L3. An unrelated transfer can be recorded as a refund | Fixed with the new refunds. Only a finalized transfer made with exactly the refund's authorization counts |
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
- CANON cannot recall a signed envelope. If a reorganization moves its payment, the envelope keeps naming a transaction that no longer exists. The correction is in the receipt, so a client that never looks there does not learn of it.
- If the payment check fails and the payer signs a new payment, a facilitator could still submit the first. That becomes a refund that is due, which a person has to send.
- The RPC must support the `finalized` block tag. If it does not, payments are unavailable.

### What the phase 2 fixes do not cover

**The keepers and the public register (M11)**
- **M11 is not solved.** The tests ran on one machine, with a local chain that CANON can turn back. They show that the logic finds a rollback of the primary database, the witness and both keepers in every combination. They do not show that a real chain, or keepers at other organisations, protect anyone. None of that exists.
- Two keepers under one administrator are one. Nothing can check that they are apart.
- If both keepers and the client use providers that lie, an unpaid response can count. Whoever pays has to choose a provider of their own.
- They look at the payment, and not at the data. False data in a response that was paid for is not found.
- The register shows which payment had an outcome, and not the text. If every copy is lost, the payer cannot be served again, and there is no refund by itself.
- Whoever steals the publisher's key can stop all paid calls and refunds. So can one operator, on purpose. Going on takes two operators and the checker.
- A response counts only once its entry is on the chain, so paid calls wait for a block, and stop with the register. Cost and delay under load have not been measured.
- The keepers keep every text for good, encrypted with the payer's retrieval nonce. Whoever gets that nonce can read it.
- **The owners of the refund wallet have to run the check.** The multisig does not enforce it, so enough of them can pay whatever they sign.
- A response that a payer proved to be unreadable goes on record as a refund at the keepers, and the witness cannot approve the payout yet.
- Old clients that only verify still believe the old key, also after it was revoked.

**The witness (M11)**
- The witness alone cannot tell if it and the primary database both go back to before the same decision. The keepers can, as far as they have it. For what they do not have, the rules depend on operators running `freeze` and `import`, and on two operators not confirming wrongly.
- Nothing can check that the two databases are at different provider accounts. The API only refuses the same host.
- The witness's owner login can change anything. So can its provider. Signatures show a changed, added or reordered entry to everyone, but not that the newest ones were removed. Only a copy shows that.
- Paid calls stop if the witness, its standby or the network to it fails. After every restart, payments that were charged and undecided wait for two people.
- Only one instance takes paid calls, and each needs several entries at the witness, one at a time, and a look at the chain by the checker. That limits throughput, and has not been load-tested.
- A response that was decided, and whose text was lost with the primary database, comes back from the keepers. If it never reached them, it cannot be delivered. The payer gets `RESPONSE_EXPIRED`, and no refund.

The tests in `apps/api/test/witness` run the real API and real Postgres servers through kills, network faults, restores, snapshots and promotions of a standby. They shorten some of the waiting times. `model.test.ts` is different: it tries every order of events in a small model of the rules, with one payment, two instances, two copies, two restores and at most six entries of history. It shows that the design holds within those bounds, and that each rule is needed. It says nothing about the code, and leaves out `import`, corrections and visible restarts.

**Upgrades of the witness**
- They have been tested only with Postgres 16 on one machine, and with test records. No managed service and no real witness has been upgraded, so nothing here shows that an upgrade is safe in production.
- The checks find loss, damage and careless edits. Entries from before the API signed have no signature, so the owner of the witness could write others that add up. Only an older copy would show it.
- `witness digest` reports what does not add up, and nothing repairs it.

**The payment checker**
- Whoever takes over the API **and** the checker, with both keys, can decide falsely at the witness. `operator audit` finds it afterwards. They can release nothing, approve no refund, and make no unpaid response count while a keeper or the client looks honestly.
- It protects only if it runs apart from the API, with other credentials. Nothing can check that.
- Whoever takes over the checker alone can stop payments, and can state false facts, which cannot be changed. A false `never_paid_final` keeps a payment from its response and from its refund: only two operators' `disprove` helps, once it was called void.
- Its two providers have to be independent, which nobody has shown for any two real ones. If both lie in the same way, it confirms what they say. Nor can it know more than they do about USDG's rules, which are reviewed by hand for one version of its code.
- It cannot judge whether the data in a response is true, and it sees each response.
- If a payment was cancelled and that is found only long after its expiry, it can stay open for ever. Nothing was charged for it.

#### Late registration

- The witness cannot see the chain. It takes the checker's word for the evidence. A checker that was taken over could register payments that never were. They would only be held.
- Two providers that are wrong in the same way, or are really one, can get a false payment registered. It would be held too. Nothing in the software can tell whether two providers are independent.
- **If both databases go back to before a payment was registered, one that was already answered looks exactly like one that never was** (M11). It comes back held, with good evidence that it was paid. Releasing it gives a second outcome. Only the operators' investigation prevents that.
- A late payment is not registered while a provider is down or behind. It is reported every time CANON looks, and nothing is lost by waiting.
- The providers are asked for old events and receipts, not for old state, because the public provider does not keep state as far back as its finalized block.

### What still depends on trusting operators

The software knows keys, not people. **Two signatures are not proof of two people**, and nothing stops one person from holding two keys. The enrolment officer has to, and M-3 stays open until that has been done and shown. In this table, "two keys" means the login **and** the key of two operators on the list.

| Recovery | What a wrong or dishonest use can do |
| --- | --- |
| `confirm`, two keys | Free payments whose decision was lost, so that one gets a second outcome |
| `release`, two keys | The same for one payment, and for one that was registered late |
| `refunds close`, two keys | Give up a response that the payer could still have collected. A refund is then due, which needs two keys again and is switched off in production |
| `witness void`, two keys | Nothing by themselves. The payment checker has to find that the payment can never be made |
| `import`, two keys | Put back only what the API and the payment checker signed. With both of their keys as well, anything |
| `freeze`, **one** login | Stop all paid calls until two operators resume |
| `operator stop`, **one** key's owner | Stop both keepers, until two operators and the checker let them go on |
| `operator record`, two keys | Put a refund on record, so that no response can count for that payment. It pays nothing by itself |
| `operator reopen`, two keys **and** the checker | Let the keepers go on without looking for what was lost. A payment whose outcome is in the register gets no second one, whatever they sign |
| `operator suspend`, **one** key's owner | Keep another operator from approving, until two others make a new list |
| A list of operators, two keys | Anything on it: another vault, price or refund wallet, or more operators, who then wait 24 hours. Everyone sees it in the history |
| `recovery`, its three keys together | Replace all operators, while everything is stopped, and 72 hours before the new ones can act |
| The level of the RPC providers on the list | Say that two providers are independent that are really one |
| `import`, two keys | Put back payments and decisions that never were, if the second person uses the same prepared database as the first. A copy of their own prevents it, and nothing can check that they have one |
| Any command, with settings that someone else prepared | Accept a false list or a lying provider. Each person needs their own `RPC_URL`, and `OPERATOR_LIST` from the officer |
| `upgrade`, `downgrade`, `install --replace-lost`: the owner's login | Change every record and rule. That cannot make a valid signature, so a running or new API refuses made-up approvals. But the owner can remove the newest entries, and only a copy shows it |

**What errors say (M-2a)**
- `payment.status` is as good as the RPC. One that lies about the chain can make it wrong, as it can for a payment itself (see M9).
- If CANON stopped before a payment was registered at the witness, that payment cannot be finished, and its error says so. Whoever holds it can still submit it. Then it is registered late, and waits for operators.
- `not_submitted` speaks for CANON only. A facilitator that has seen a payment could submit it on its own.
- The website cannot keep a payment in a browser that stores nothing, or after the visitor clears its data. In the first case it says so and warns before the page is closed.
- Anyone who can run scripts on the website's origin, or use the same browser profile, can read the saved payments and secrets, and so fetch those responses. They cannot redirect the money.

**Refunds**
- They are switched off in production until a real multisig has been tested. Only a mock multisig has been, with the real USDG contract on a private copy of the chain.
- The nonce protects against a second refund from one wallet. Another wallet loses that protection. So the wallet is on the list that two operators sign, and changing it is refused while the old one could still pay.
- USDG's owner can change its rules. The refund commands stop if its code changes, but payments do not (see L7).

**Payments (M10, M12, M13)**
- Ordinary x402 clients are refused before their payment is submitted. Clients need `createCanonPayment`.
- After a restart of the API, a client has to ask for new terms before it can pay, because the epoch changed.
- The gas wallet must be used by nothing else. A transaction sent by hand from it can take the place of a settlement.

**Limits (M2, M4)**
- Customers of a host that splits a /64 between them share one limit, until you add its range to `SHARED_IPV6_RANGES`. A payer can still collect a response already paid for.
- Each payment gives its payer 10 more requests a minute, for that one response, until it is delivered and has expired. Somebody with many open payments gets as many for each. All payers at one address together get 60 a minute, so a neighbour who copies settled payments from the chain can use those up.
- Looking up whether a payment is on record costs one database query. A /48, or an address outside IPv6, gets as many of these a minute as the highest tier gets requests.
- An attacker with many networks can still use many limits.
- Two callers can take all eight slots of one provider while it is slow. The others then wait for that provider, and for nothing else.
