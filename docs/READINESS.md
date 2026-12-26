# Readiness

All tests, and the read-only checks against mainnet, last passed in CI on 2026-12-26, for commit `9d1d094` (run 51955803961). **No contract has been deployed to mainnet, and no mainnet transaction has been sent.**

## Verdict

**Not ready to launch, and not ready for production.** A security review of commit `a244437` found launch blockers. Those are fixed and have regression tests, but some lower findings are still open, refunds are switched off until a real multisig has been tested, the contracts have not been audited, and M11 and M-3 are open. [Security findings](SECURITY.md) lists each one with its status.

## Verified

### Against Robinhood Chain mainnet, read-only

| What | Result |
| --- | --- |
| Chain | The public RPC serves chain 4663 |
| USDG | "Global Dollar", 6 decimals. Address matches [Robinhood's documentation](https://docs.robinhood.com/chain/contracts/) |
| USDG payments | Signing domain is as configured, and `authorizationState` (EIP-3009) is supported |
| AAPL, NVDA, TSLA tokens | Addresses match [Robinhood's asset list](https://docs.robinhood.com/chain/stock-token-apis/) |
| Chainlink feeds | All three answer and describe the right ticker |
| Uniswap v2, v3 and v4 | Pools found and priced on each |
| Aero and Ramses | Factory addresses are on the [Aero](https://app.aero.xyz/docs/security/) and [Ramses](https://www.ramses.xyz/docs/contract-addresses) sites. WETH/USDG pools found and priced on both. Ramses DLMM prices and fees matched the pools' own `getSwapOut` quotes |
| Wallet and transaction reads | Balances read, and a live swap decoded |
| Web2 normalizer | A live JSON document was fetched by URL, normalized and signed. Checked before `canon/2` |
| Deployment | `Deploy.s.sol` simulated with all three contracts, using WETH as a stand-in staking token: about 4.8 million gas, 0.0002 ETH at the gas price then |

### On a private copy of mainnet (`pnpm check:fork`)

A payment through the real USDG contract reached the fee vault, and the paid response verified. The contract's own events tied the signed transaction hash and authorization nonce to that transfer. A retry returned the same bytes with no second charge, and a wrong retrieval nonce or another request got a 403. The vault's `totalFeesCollected` matched our ledger before any routing. The oracle signer committed the checkpoint, and `verifyReceipt` proved the receipt.

Attacks from the security reviews were repeated there. A contract wallet whose signature check burns 28 million gas was refused at no cost, one that burns only outside simulations cost about 108,000 gas, and one that burns below the cap was served for about 207,000. A payment from a wallet without USDG was refused and not stored. A payment that a simulated reorganization moved was reported with both transactions, and its corrected attestation was valid and in the checkpoint. A payment submitted by someone else after a failed request still got its response. A refund was paid once from a mock multisig, and a second submission of it reported success and moved nothing.

### Automated tests

| Suite | Tests |
| --- | --- |
| Contracts (Foundry) | 38 |
| Core | 130 |
| API, on a local chain with a mock USDG and test pools, on Postgres 16 | 286 |
| The same on SQLite, without 7 that need a Postgres server | 279 |
| Witness, refunds, keepers and the public register, with Postgres 16 servers that the tests start, stop and restore | 335 |
| Payment checker: its settings and its server | 25 |
| Keepers: their settings and their server | 22 |
| Website | 38 |
| Model of the witness's rules, which checks the design and not the code | 8 |

The API suite also holds the [open security findings](SECURITY.md), as 9 tests on each database that pass only while the attack still works. They are not counted here. One more test is skipped on Postgres, because it needs a trigger of SQLite, and one on SQLite, because it needs a Postgres server.

24 of the API tests are about the public test environment, and not about the product.

`pnpm typecheck` and `pnpm build` also pass. On a local chain with payments on, both demo agents, the payment example shown on the site, and the sandbox in a browser all completed. In the browser, a paid reply was dropped and the page reloaded: the response was recovered with one signature and one charge.

What the payment tests cover:

- Transactions that mix genuine payments with unrelated authorizations, the same nonce spent on something else, repeated transfers, and wrong amounts or recipients
- A stop at each step of a paid call, then a restart on the same database with changed source data and, once paid, no facilitator
- Lost replies, concurrent retries, expired and cancelled authorizations, a chain reorganization, and signing that fails or changes key after payment
- The retrieval nonce: missing, malformed or wrong, over REST and MCP, and its absence from responses, receipts, database and logs
- The 30-day path, and refunds: two people, wrong signatures, a claimed transaction that is something else, repeated submission, expiry, a lost record, and a changed USDG
- The witness: kills at each step, network faults, restores and snapshots of either database or both, two instances, a promoted standby, and the same attacks with a protection removed
- Stopping, importing and resuming: everything that one operator's login can call, forged records, a contradiction in the last of 10,000, approvals for an older history, and each rule taken away in turn
- What operators sign: every altered field, replays, expired approvals, one person with two logins or two signatures, stolen logins and keys, approvals written straight into the database, and each rule taken away in turn. An API that finds one stops, and does not start again
- The signed history: entries that were edited, relabelled, removed, reordered, cut off or made up with hashes that add up, a forged import by two valid operators, a lost, wrong or changed key, a signing service that fails or answers too late, copies checked without a database, and each rule taken away in turn
- The life of the list of operators: starting, enrolment and its wait, suspension, revocation, lapse, recovery, and a list that was changed only in the database
- The audit, a payment that was falsely called void, what owners of the refund wallet check, and a change of that wallet
- Refunds that nobody is owed: made-up payments in both databases, another payee, amount or token, changed records, and a refund that was only marked as made
- Late registration: wrong payments and evidence, a provider that lies or is behind, reorganizations, lost messages, attempts at the same time, and restores of either database or both
- The payment checker: what a stolen API, a stolen checker and both together can do, each row of the table of what can be void, a provider that lies or is silent, false expiries, recipients and amounts, a response with another key, payment, transaction or price, each case in which something could be stuck, a lost key, a witness that goes back under it, and responses, refunds and voids that race
- Upgrades of the witness and their undoing, with every kind of record: a failure at each statement, a lost connection at each message, a server that dies at the commit, damaged records, other versions of the API, and a standby
- The keepers: every field of every signed message changed, another chain, deployment and purpose, stolen keys and lying providers in all 256 combinations, one login that tries to change the journal, and 1,000 payments with a response and a refund at the same moment
- Rollbacks of the primary database, the witness and each keeper in all 15 combinations, a stop before and after each step, and the way back from each
- A payer who gets the text with the API, the checker and both of KYRO's databases off
- The changeover, with real responses of the old kind: old records stay the same byte for byte, an old key sells nothing, and old clients sign no new terms. Checked in the API, on the web page and by an agent in a program of its own
- One payment at two deployments
- A refund whose payment already had a response in the public register: nobody is given anything to sign for it, even after two operators agreed about that entry
- The same digests and signatures in TypeScript and Solidity, and a change to every signed field

## Not verified

- **An upgrade of a real witness, or of one at a managed database provider.** Only test records on local Postgres 16 servers have been upgraded.
- **Payments on mainnet.** Only on local chains and the private copy.
- **Any hosted facilitator.** Hosted mode is not ready to rely on. Our HTTP client and failure handling are tested against the official facilitator code on a local server, which does not show that any hosted service supports USDG on this chain. An earlier version of this page claimed such a local test before one existed. Self-hosted settlement is tested.
- **SEC EDGAR, Finnhub and Twelve Data live.** Their parsers are tested on sample documents.
- **Postgres in production.** The API tests pass on a real Postgres 16 server, including dropped connections, a server that stops answering, and locks and stalls inside transactions. Failover and connection poolers of the primary database are not tested.
- **Two real RPC providers.** Late registration was tested with one local chain behind two addresses, which could each fail or lie, and once with a real payment on mainnet, read twice from the public provider.
- **The witness at a real provider.** Its tests use Postgres 16 servers on one machine. No managed service, no real network distance and no load has been tested.
- **The payment checker on a server of its own.** In the tests it ran on the same machine as the API, with two addresses of one local chain.
- **Protection against a rollback of everything (M11).** The keepers and the public register ran on one machine, with a local chain. KYRO could turn that back. No register is on mainnet, no outside organisation runs a keeper, and no recovery has been rehearsed.
- **What the public register costs, and how long it takes, under load.** One response took about 123,000 gas on a local chain, and about 2,700 each in a group of 200.
- **A payout for a response that cannot be read.** The keepers put it on record, and the witness cannot approve it yet. That needs a change to the witness, which was outside what was approved for the keepers.
- **The keepers and the public register against mainnet.** The checks against mainnet passed again on 2026-12-26 with their code in place, but do not use them. They have only run on local chains, on one machine at a time.
- **A managed key service**, for the API, the checker or a keeper. Only a stand-in on the same machine has signed.
- **Operators' devices.** Only keys in software have signed. No hardware wallet, and no managed key service.
- **That the operators are different people (M-3)**, and that two RPC providers are independent. Software cannot show either.
- **A real multisig.** Refunds have only been signed by a mock. This must be done before launch.
- **Load.** The public RPC is rate-limited, tightly enough that `check:live` has to pause between checks, and Robinhood does [not recommend it for production](https://docs.robinhood.com/chain/connecting/).
- **The Chainlink feed addresses against Chainlink's own list.** They come from third-party references. Each read checks the feed's description.

## Needs credentials or a decision

| Item | Setting | Without it |
| --- | --- | --- |
| Oracle signing key, with a little ETH to send checkpoints | `ORACLE_PRIVATE_KEY` | A temporary key is used; production refuses to start |
| Owner multisig, treasury, funded deployer | See [Deployment](DEPLOYMENT.md) | No registry or fee vault |
| Facilitator: hosted, or a wallet with ETH | `X402_FACILITATOR_URL` or `X402_FACILITATOR_PRIVATE_KEY` | No paid calls |
| Staking token | `STAKING_TOKEN_ADDRESS` | Every caller is in the public tier |
| The witness: a second Postgres with a synchronous standby, at another provider account, and a login for each of at least two operators | `WITNESS_DATABASE_URL`, `WITNESS_OPERATOR_URL` | Production refuses to start with payments on |
| Three operators with a key each on a device of their own, an enrolment officer, and three recovery keys | `OPERATOR_LIST` | Production refuses to start with payments on |
| A service that holds the key for the API's history, and signs with it | `HISTORY_SIGNER_URL`, `terms.historyKey` | Production refuses to start with payments on |
| The payment checker on another server than the API, with a login, two RPC providers and a key of its own | `CHECKER_URL`, `CHECKER_TOKEN`, `WITNESS_CHECKER_URL`, `CHECKER_RPC_URL`, `CHECKER_RPC_URL_SECOND`, `CHECKER_SIGNER_URL`, `terms.checker` | Production refuses to start with payments on, and nobody is charged while it is gone |
| Two keepers at two other administrators, each with a database, a key service and an RPC provider of its own | `KEEPER_URLS`, `terms.register.keepers` | Production refuses to start with payments on, and nobody is charged while one is gone |
| A public register: a second `CanonRegistry` on mainnet, with a publisher's wallet that holds a little ETH | `terms.register`, `PUBLISHER_PRIVATE_KEY` | The same. Its deployment needs a decision of its own |
| A key for responses that nobody paid for | `FREE_SIGNER_PRIVATE_KEY` | Production refuses to start with payments on |
| Proof that the two RPC providers are independent | `rpc` on the list of operators | No new charges in production |
| Refund wallet: a multisig with at least 3 owners, 2 of whom sign | `terms.refundWallet` on the list of operators | No refunds |
| Production RPC | `RPC_URL` | Uses the rate-limited public one |
| For each operator, a second RPC provider | `RPC_URL_SECOND` | They cannot use `witness void` |
| SEC contact | `SEC_USER_AGENT` | EDGAR requests return an explicit error |
| Quote provider keys | `FINNHUB_API_KEY`, `TWELVE_DATA_API_KEY` | Quotes only for AAPL, NVDA and TSLA |

## Before launch

1. Fix the open [security findings](SECURITY.md), and have the contracts audited.
2. Provide the credentials above and use a multisig as contract owner.
3. Deploy, then follow [Confirm](DEPLOYMENT.md#6-confirm), including one real payment of a small amount.
4. Check the data providers' terms. Some restrict reselling their data.
5. Add monitoring for `/health`, the gas wallets, checkpoint age and the log message `refund due`.
6. Set up the witness, and rehearse a restart, a lost standby and a restore with the people who will confirm them.
7. Test the real refund multisig on a private copy of the chain, then switch refunds on in a reviewed change. See [Refunds](DEPLOYMENT.md#refunds).
8. Decide how quickly you pay refunds, and publish it.

## Known limits

- **Trust.** A signature proves what KYRO reported, not that the source was right.
- **Stock Token prices are per token, not per share.** They include reinvested dividends. `basis` and `uiMultiplier` say so in each response.
- **Quotes are marked stale after 24 hours.** Stock feeds follow market hours, so weekend and holiday quotes will be stale. The sequencer uptime feed is not checked.
- **EIP-7702 wallets.** Payments are refused if the payer's wallet has delegated code that does not accept the signature.
- **Empty pools** are listed with a null price.
- **Small pools** are listed at their own price, which can be far from the market. Use `reference`: the deepest pool whose balance is known, given only if at least one other pool holds 1% as much and all such pools are within 3%. Otherwise it is null and a signed warning says why.
- **Aero and Ramses stable-curve pools** are not read. Ramses v3 spacings enabled after 2026-12-24 need a code change.
- **A leaked oracle key** can also commit false checkpoints until the owner revokes it.
- **No unstaking delay** means one stake can be moved between wallets, giving each a tier for up to 10 seconds.
- **Refunds are switched off in production.** KYRO decides when one is due and proves whether it was paid, but never sends one. See [Refunds](DEPLOYMENT.md#refunds).
- **A reorganization deeper than `X402_CONFIRMATIONS`** could remove a payment after its response was signed. The signed transaction hash would then not be on the chain. KYRO notices once later blocks are finalized. It marks the receipt `reversed` and leaves it out of checkpoints, or signs a correction if the payment landed in another transaction.
- **An expired or cancelled payment** is confirmed as such only by a finalized block, about 18 minutes later when measured.
- **A response can be collected only until it expires**, 5 minutes after signing by default. After that it is gone, though it was paid for. Raise `ENVELOPE_TTL_SECONDS` to allow longer.
- **Ordinary x402 clients** are refused when they pay, before the payment is submitted. Payments must be made with `createCanonPayment`. Clients that sign a new payment on every retry can pay twice.
- **One instance takes paid calls**, and after it restarts, payments that were charged and undecided wait for two operators.
- **Operators lapse after 90 days** at most, and so does the record about the RPC providers. In production KYRO takes no payments after that until two operators have renewed it.
- **The payment clock.** Authorizations valid for more than 15 minutes are refused, so a payer's clock must be roughly right.
- **A thief of the publisher's key can block one refund for good.** If they publish a false response to a payment before its refund is public, that refund is never signed for, even after the operators have let the keepers go on. This is on purpose, so that no payment ends with both. There is no other way yet to pay that payer back.
- **Paid responses are stored unencrypted** while they are kept. See [Retention and backups](DEPLOYMENT.md#retention-and-backups).
- **Rate limits and the priority queue** are per API instance. Run one active instance for strict tier priority. See [Running several API instances](DEPLOYMENT.md#running-several-api-instances).

## Production risks that are not resolved

Tests on one machine cannot settle any of these, and each one blocks a launch.

| Risk | What is missing |
| --- | --- |
| Everything goes back in time at once (M11) | A public register on a chain that KYRO cannot turn back, keepers at other organisations, and a rehearsed recovery |
| Two operators may be one person (M-3) | An enrolment officer who checks people in person, and keys on devices of their own |
| The RPC providers may be one | Proof that they are independent. Software cannot give it |
| Refunds | A real multisig that passed the check in [Refunds](DEPLOYMENT.md#refunds). Until then refunds stay disabled in production |
| The keepers may be one | Two administrators who are not KYRO's |

## Scope of the keepers' step

The keepers, the public register and the new client (step 8c) are complete. They were accepted on 2026-12-26, after CI run 51955803961 passed for commit `9d1d094`. **That is not an approval for production**: the risks above stay open. The work differs from the approved list of files:

| Difference | Files |
| --- | --- |
| Changed as well | `apps/checker/src/`, `packages/core/src/authority.ts`, `packages/core/package.json`, `apps/api/src/authority.ts`, `apps/api/src/witness.ts`, `apps/api/src/cli/refunds.ts` |
| Added as well | `apps/api/src/release.ts`, `apps/api/src/journal.ts` |
| Listed, and not changed | `packages/core/src/payload.ts`, `packages/core/src/sign.ts`, `packages/core/src/chain/payment.ts`, `apps/api/src/checkpoints.ts`, `apps/api/src/contracts.ts` |
| Commits | A backup of the unfinished work (`ca4685e`) is in the history, so the step is more than one commit |

Each of its 127 protections was taken away in a copy of the code, to see whether a test notices. Six are not noticed, because another check catches the same thing:

| Taken away | What still catches it |
| --- | --- |
| A client's check that the transaction of the payment succeeded | A failed transaction has no events, so no payment is found in it |
| The root in an entry of the register | The same root is compared in the data of the call |
| The number of an entry while the register is read | The count at the end |
| An archive that contradicts what is on record | No list can add or change the archive once there are keepers, and nothing is recorded before it is there |
| An entry of the other keeper that cannot be believed | The same check just before anything is written |
| A reopening that operators signed for another journal | The journal's own rules, which the checker applies before its answer counts |

These runs were made one part at a time while the code was being finished, and not all again on the final code.

## Changed after independent review

| Request | Result |
| --- | --- |
| Aero and Ramses | Added, with addresses from their official sites |
| Staking without locks | Cooldown removed. `unstake` pays out at once. `getTier(address)` added |
| Tiers with real effect | Limits and discounts were already applied. Priority access was missing and is added |
| `totalFeesCollected` | Added, and shown by `/v1/stats` and the dashboard with the unrouted amount |
| Registry | `verifyReceipt` added. A signer or the owner commits. The separate committer role is removed |
| Payments | Transaction hash saved before delivery. A wrong hash or lost reply no longer hides a real transfer. Facilitator calls limited to 30 seconds |
| Visual direction | Meets the listed criteria. **Not compared with the approved concept**, which is not in the repository |
| CI | Runs on pushes to `main` and `claude/**`, and on pull requests, with a separate job for the mainnet checks |
