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
| Facilitator | A little ETH | `X402_FACILITATOR_PRIVATE_KEY`, only if self-hosted |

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

## Moving from SQLite to Postgres

Set `DATABASE_URL` and restart: tables are created at startup. Existing SQLite rows are not copied. Receipts already checkpointed remain provable only from the old database, so keep it or copy the rows across.
