# Deployment

Nothing in this repository deploys by itself. Every step that sends a transaction is marked.

## 1. Check the network

```bash
pnpm check:live   # read-only
pnpm check:fork   # a full payment with the real USDG contract, on a private local copy of the chain
```

All checks should pass before you continue.

## 2. Choose accounts

Use a separate key for each role.

| Role | Holds | Notes |
| --- | --- | --- |
| Contract owner | Nothing | Use a multisig. Can change signers, fee shares and tiers |
| Deployer | ETH | Needed once |
| Oracle signer | A little ETH | `ORACLE_PRIVATE_KEY`. Signs responses and sends checkpoints |
| Facilitator | A little ETH | `X402_FACILITATOR_PRIVATE_KEY`, only if self-hosted. Payers can waste some of it, so keep little there and alert on the balance |

## 3. Deploy the contracts

```bash
cd packages/contracts
export CONTRACT_OWNER=0x... ORACLE_SIGNER=0x...
export USDG_ADDRESS=0x5fc5360D0400a0Fd4f2af552ADD042D716F1d168
export FEE_TREASURY=0x...
# Optional second recipient:
export FEE_OPERATIONS=0x... FEE_OPERATIONS_BPS=2000
# Optional staking. Amounts are in the token's smallest units:
export STAKING_TOKEN_ADDRESS=0x... TIER_1_THRESHOLD=... TIER_2_THRESHOLD=... TIER_3_THRESHOLD=...
```

Simulate first. This sends nothing:

```bash
node tools/forge.mjs script script/Deploy.s.sol --rpc-url https://rpc.mainnet.chain.robinhood.com
```

Then deploy. **This sends irreversible transactions.** Import the deployer key into an encrypted keystore instead of putting it on the command line:

```bash
cast wallet import canon-deployer --interactive   # cast is part of Foundry
node tools/forge.mjs script script/Deploy.s.sol --rpc-url https://rpc.mainnet.chain.robinhood.com --account canon-deployer --broadcast
```

The script refuses to run on any chain other than `CHAIN_ID` (4663 by default), and checks that the fee token has 6 decimals. Without a staking token it skips `CanonStaking`, and every caller is in the public tier.

Contracts can be verified on Blockscout with `forge verify-contract --verifier blockscout --verifier-url https://robinhoodchain.blockscout.com/api`.

## 4. Run the API

Set at least these in production:

```
NODE_ENV=production
HOST=0.0.0.0
PUBLIC_API_URL=https://api.example.com
CORS_ORIGINS=https://example.com
TRUST_PROXY_HOPS=1
DATABASE_URL=postgres://...
ORACLE_PRIVATE_KEY=0x...
RPC_URL=https://...
X402_ENFORCE=true
X402_PAY_TO=<CanonFeeVault>
X402_FACILITATOR_URL=https://...
REGISTRY_ADDRESS=<CanonRegistry>
STAKING_ADDRESS=<CanonStaking>
CHECKPOINT_INTERVAL_SECONDS=3600
```

```bash
pnpm install --frozen-lockfile && pnpm build
pnpm --filter @canon/api start
```

To keep ETH off the oracle key, set `CHECKPOINT_PRIVATE_KEY` to a second key that the owner has authorized with `setSigner`. That key can then also sign responses, so protect it equally.

Keep keys in your platform's secret store. Set `CHECKPOINT_INTERVAL_SECONDS` on one instance only. `/health` returns 200 while the database works, and reports `degraded` if the RPC or payments are unavailable.

### Running several API instances

**For strict tier priority, run one active API instance.** Raise `MAX_CONCURRENT_READS` as far as your RPC provider allows, and keep a second instance only as a standby.

What each part does when several instances run behind a load balancer:

| Part | Shared? | Effect |
| --- | --- | --- |
| Receipts, payments, caller nonces | Yes, with Postgres | Safe. One payment or nonce works once across all instances |
| Priority queue | No | Each instance orders only its own requests. A public request at an idle instance runs before a top-tier request waiting at a busy one |
| `MAX_CONCURRENT_READS`, `READ_QUEUE_SIZE` | No | Multiplied by the number of instances. The RPC can receive that many more reads |
| Rate limits | No | A caller spread over N instances can reach up to N times its limit |
| Tier cache | No | Each instance can use a tier for up to 10 seconds after unstaking |
| Interrupted payments | Yes, with Postgres | Any instance can finish them |
| Self-hosted payments, scheduled checkpoints | No | Run each on one instance only |

If you run several anyway:

- Use Postgres. SQLite is for one instance.
- Set `MAX_CONCURRENT_READS` to the total your RPC allows divided by the number of instances. This protects the RPC but does not make priority global.
- Balance by least outstanding requests, so that one instance is not queueing while another is idle.

Balancer settings, sticky sessions and larger queues cannot give consistent priority, because no instance knows what is waiting at another. That needs one shared scheduler, which **is not built**. It would have to provide:

1. **One queue** in a shared store such as Redis, ranked as `PriorityScheduler` ranks it: tier plus one for every 2 seconds waited, timed by the store's clock.
2. **One concurrency limit**, with slots taken and handed over atomically. Each slot needs a lease that expires, so a crashed instance does not hold it forever, and is renewed while a read runs.
3. **One queue limit** that evicts the lowest tier wherever it is waiting, and tells the instance holding that request.
4. **Shared rate limits**, for example the Redis store of `@fastify/rate-limit`.
5. **A decision about outages.** If the store is down, either refuse reads with `OVERLOADED`, or fall back to per-instance queues and report it in `/health`.

`PriorityScheduler.run(tier, work)` is the only place the service uses the queue, so a shared version can replace it there. `/v1/oracle/info` reports `capacity.scope: "instance"` so that clients can see the current behavior.

## 5. Run the web app

Set `NEXT_PUBLIC_API_URL` and `NEXT_PUBLIC_CANON_SIGNER` before building, because they are compiled in.

```bash
pnpm --filter @canon/core build && pnpm --filter @canon/web build && pnpm --filter @canon/web start
```

## 6. Confirm

1. Open `/v1/oracle/info`. `signer.authorizedOnchain` should be `true`.
2. Open `/health`. `payments` should be `ready`.
3. Run `pnpm demo` with a funded agent wallet. **This spends a small amount of USDG.**

## Changing the signer

1. The owner calls `setSigner(newSigner, true)`.
2. Tell consumers the new address, then change `ORACLE_PRIVATE_KEY` and `NEXT_PUBLIC_CANON_SIGNER`.
3. After old envelopes have expired, call `setSigner(oldSigner, false)`. If a key has leaked, do this first.

## Refunds

**This is a policy that a person carries out. CANON has no automated refunds.** No key it holds can send one: x402 payments go straight to `X402_PAY_TO`, and `CanonFeeVault` can only route USDG to its configured shares. The software detects that a refund is due, keeps the evidence, stops the response from also being delivered, and checks onchain that the refund was sent.

**When one is due.** Only if a call was paid for and no response was ever signed. That should be rare: the payload is saved and a trial signature made before CANON submits a payment, and a retry signs as soon as the fault is fixed. It can also happen if a facilitator submits a payment for a request that failed, and the payer does not retry before it expires. It is not due if a response was signed but not collected before it expired. The error then says so, and the response's hash and signature are in its receipt.

**Who owes it.** The operator of the API that took the payment, from their own funds, normally the multisig behind `FEE_TREASURY`. The amount is exactly what was paid, in USDG on the same chain, to the address that paid. Never send it to another address, whoever asks: the payer's address is the only proven identity.

**What happens over time**

| When | State | What the payer gets |
| --- | --- | --- |
| Payment confirmed, no signature yet | `settled` | Every retry tries to sign the saved payload |
| 30 days after confirmation, nobody collected it | `refund_due`. The payload is deleted for good, and the API logs `refund due` as an error | `REFUND_DUE` (410) with the payment id and transaction |
| Operator closes it earlier | `refund_due`, the same way | The same |
| Refund sent and recorded | `refunded` | `REFUND_DUE` (410) naming the refund transaction |

The 30 days start when CANON confirms the payment. The row itself is never deleted.

**Evidence.** `pnpm --filter @canon/api refunds` lists each case with its payment id, amount, payer, recipient, transaction hash, transfer log index, authorization nonce, endpoint, payload hash and dates. The payment can be checked by anyone on the chain. That no response was signed is shown only by CANON's own database, so keep its backups. A payer who holds a signed envelope naming that payment was served.

**Procedure**

1. Alert on the log message `refund due`, and run `refunds` weekly. A `settled` row more than a few minutes old means that the payer has not come back, or that signing fails. Look for `a paid call was interrupted` in the log.
2. If signing can be repaired, repair it. The payer's next retry then succeeds. A new signer key can sign old payloads.
3. If it cannot, for example because the signer is lost for good, run `refunds close <payment id>`. It needs a payment that is `final`. This is final: the payload is deleted, so the payer cannot get both a response and a refund.
4. Check the payment on the explorer: the transaction, the log index, the payer and the amount.
5. Send the exact amount from the treasury to the payer. **This is a mainnet transaction, sent by you and not by CANON.**
6. Run `refunds record <payment id> <transaction hash>`. It confirms onchain that the USDG arrived, and accepts each transfer for one payment only.

Aim to send a refund within 7 days of it falling due, and publish the commitment you choose with your terms.

## Retention and backups

[Retention](ARCHITECTURE.md#retention) lists what is stored and for how long. Paid responses are stored unencrypted while they are kept, and the database holds payer addresses. Restrict access to it, encrypt the disk, and expire backups, because a backup outlives these limits.

Do not restore an old backup over a live database. Payments made since would be forgotten, and their payers could no longer collect.

## Upgrading from canon/1

The migration runs at startup and keeps old rows. Back up the database first, because it is not reversible. Old paid receipts stay, but their responses cannot be fetched. Any payment that was interrupted is checked against the chain again, and becomes a refund that is due if it was paid. An earlier `CanonRegistry` cannot verify `canon/2`, so deploy the new one. Clients must send a retrieval nonce with every payment.

## Upgrading to finality checks

The migration `0002_finality` adds one column at startup. Older paid receipts are then checked once against the chain, in batches of up to 1,000 every 30 seconds. The RPC must support the `finalized` block tag.

The migration `0003_moved_payments` adds one more column, which stays empty unless a reorganization moves a payment. CANON now sets `statement_timeout` and `idle_in_transaction_session_timeout` when it connects to Postgres. A connection pooler has to accept these; none has been tested.

## Moving from SQLite to Postgres

Set `DATABASE_URL` and restart: tables are created at startup. Existing SQLite rows are not copied, so first wait until no payment is unresolved and `refunds` lists nothing open. Receipts already checkpointed remain provable only from the old database, so keep it or copy the rows across.
