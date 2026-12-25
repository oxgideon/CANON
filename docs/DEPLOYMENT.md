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
| Oracle signer | A little ETH | `ORACLE_PRIVATE_KEY`. Signs paid responses and sends checkpoints |
| Free signer | Nothing | `FREE_SIGNER_PRIVATE_KEY`. Signs only what nobody paid for |
| Two keepers | Nothing | `KEEPER_SIGNER_URL`, one each, at two administrators who are not CANON's. See [The keepers](#the-keepers) |
| Publisher | A little ETH | `PUBLISHER_PRIVATE_KEY`, at the first keeper. Pays for the public register, and has no other power |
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
WITNESS_DATABASE_URL=postgres://...
OPERATOR_LIST=<version>:<hash>
HISTORY_SIGNER_URL=https://...
CHECKER_URL=https://...
CHECKER_TOKEN=...
KEEPER_URLS=https://...,https://...
ORACLE_PRIVATE_KEY=0x...
FREE_SIGNER_PRIVATE_KEY=0x...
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

### The witness

Paid calls need [the witness](ARCHITECTURE.md#the-witness). In production the API does not start with payments on unless `WITNESS_DATABASE_URL` is set and names another host than `DATABASE_URL`. That is all it can check. **You have to make sure** that the two are at different provider accounts, with different credentials and backups, so that no single mistake reaches both.

It needs a Postgres server with a synchronous standby (`synchronous_standby_names`). Only Postgres 16 on Linux has been tested, and no managed service has been tested. To set it up:

1. Create an empty database, and run `witness install` with `WITNESS_ADMIN_URL` set to its owner's login, and `DATABASE_URL` to the primary database. It refuses if that database was used with a witness before. Commands are run as `pnpm --filter @canon/api witness <command>`. `--without-standby` is for tests only.
2. Create one login for the API with the role `canon_witness_api`, one for the [payment checker](#the-payment-checker) with `canon_witness_checker`, and one for **each person** with `canon_witness_operator`. Nobody may hold two. Keep the owner's login offline: it can change anything.
3. Give each person a login of their own to the primary database, that can read everything and change only the record of refunds. The API's login could write payments. Run this as the login that the API uses, after the API has started once:

   ```sql
   -- operator logins
   CREATE ROLE canon_operator;
   GRANT USAGE ON SCHEMA public, drizzle TO canon_operator;
   GRANT SELECT ON ALL TABLES IN SCHEMA public TO canon_operator;
   GRANT INSERT, UPDATE ON refunds TO canon_operator;
   ALTER DEFAULT PRIVILEGES IN SCHEMA public GRANT SELECT ON TABLES TO canon_operator;
   ```

   Then, for each person: `CREATE ROLE <name> LOGIN PASSWORD '…' IN ROLE canon_operator`.
4. Set `WITNESS_DATABASE_URL` for the API, and `HISTORY_SIGNER_URL` to the service that [signs its history](#the-signed-history). Operators set `WITNESS_OPERATOR_URL` and `DATABASE_URL` to their own logins, and `RPC_URL` to a provider that they chose themselves.
5. Put the first list of [operators](#operators) in force, and set `OPERATOR_LIST` for the API, the checker and each operator. Start the [payment checker](#the-payment-checker). Until then no API begins to take payments.
6. Alert on the log message `paid calls are stopped`, on `payments` in `/health`, and on `witness held`.

| What happened | What to do |
| --- | --- |
| The API restarted | Paid calls work at once. Payments that were charged and undecided are held. One person runs `witness confirm`, and another `witness approve <number>` |
| The witness restarted, or its standby was promoted | Paid calls stop. Find out why, and that no write was lost. Then `confirm` and `approve` |
| The standby is gone | Paid calls stop. Repair it. They go on by themselves |
| The witness or the primary was restored, or `witness status` says that our copy disagrees | **Do not confirm.** See [Stopping payments and putting records back](#stopping-payments-and-putting-records-back) |
| Something is wrong, and you do not know what yet | One person runs `witness freeze`. It only stops things |
| `decided twice, differently` | The two databases contradict each other about a payment. Stop, keep both, and investigate |
| The log says `it has version …` | The witness and the API are of different releases. Nothing is decided. See [Upgrading the witness](#upgrading-the-witness) |
| The log says that the key for the history cannot be used, or is not the approved one | Nothing is recorded meanwhile. See [The signed history](#the-signed-history) |
| `its history cannot be believed` | Someone changed the witness, or put something back that the API never signed. **Do not confirm.** Keep both databases, and compare your export with `witness compare` |
| The witness is gone for good, with its standby and backups | `witness install --replace-lost` in an empty database, then a first list that names the key which signed the lost history, then `import` and `resume`, as [below](#stopping-payments-and-putting-records-back). This keeps the witness's identity, without which a refund could be paid twice. Decisions that the primary database had not copied are lost |
| The log says that the payment checker cannot be reached | Nobody new is charged. See [The payment checker](#the-payment-checker) |
| `witness held` shows a payment as `unregistered` | It was taken while CANON had no record of it at the witness. See [Late registration](#late-registration) |
| One payment stays held for another reason | Compare its receipt, the chain and the logs. If it was never answered or refunded, `witness release <key>`, and another person approves. If it was never made, and cannot be any more, `witness void <key>`, which takes two and the checker |

`confirm` states that **no decision was lost**. The commands refuse it when the histories visibly disagree, but they cannot see a loss on both sides. Read the provider's log of restarts and restores first.

### The payment checker

[The payment checker](ARCHITECTURE.md#the-payment-checker) is `apps/checker`. Without it the API takes no payments. It is worth something only if whoever gets into the API's server does not get the checker as well. **You have to make sure** that it runs on another server, best at another provider, with credentials that nobody can reach from the API's. Nothing can check that.

1. Create its login with `CREATE ROLE <name> LOGIN PASSWORD '…' IN ROLE canon_witness_checker`.
2. Put its key into a service of its own, as for [the API's history](#the-signed-history), and set `CHECKER_SIGNER_URL`. Two operators approve the key's address as `terms.checker`. No managed key service has been tested.
3. Set `WITNESS_CHECKER_URL`, `OPERATOR_LIST`, `CHECKER_TOKEN`, `RESPONSE_SIGNER` (the address of the key that signs paid responses), and `CHECKER_RPC_URL` and `CHECKER_RPC_URL_SECOND`. In production the two must be different companies on the list of operators, and best not the API's provider either. It does not start in production with any key or database of the API's in its settings.
4. Run `pnpm --filter @canon/checker start`. It listens on `CHECKER_HOST` and `CHECKER_PORT` for the API only, so put TLS and a private network in front. `/health` returns 200 while it works. Run one of them: two do no harm, and get in each other's way.
5. Set `CHECKER_URL` and `CHECKER_TOKEN` for the API.
6. **Then each operator makes a new `witness export`.** Once the checker has begun, a copy of the history without its signature can no longer be put back.

| The checker's log says | What to do |
| --- | --- |
| `the checker confirms nothing for now` | It gives the reason. Payments that were made wait, and it goes on by itself once the reason is gone |
| `the checker refuses what was proposed` | The chain shows something else than the API or two operators said. Find out who is wrong. If money came in, two operators can release the payment, and end it with `refunds close` |
| `the history of the witness cannot be believed` | It stopped for good. See [Stopping payments and putting records back](#stopping-payments-and-putting-records-back), and restart it only after that |
| `it is not final yet`, or that the providers contradict each other, for long | Nothing is decided meanwhile, and operators cannot overrule it. Find out which provider is wrong. Two operators can approve another one |

If its key is lost or stolen, `witness freeze`, then two operators approve a list with another `terms.checker`. What the old key signed before that entry stays valid, so run `operator audit` and look at what it stated since it may have been stolen. A fact that it stated falsely cannot be changed. Restart the checker with the new key.

### The keepers

[The keepers](ARCHITECTURE.md#the-keepers) are two copies of `apps/keeper`. Without both of them nobody is charged, and without what they sign no client takes a paid response. They are worth something only if CANON cannot change them. **You have to make sure** that each one runs under another administrator, best another organisation, with its own database, key service and RPC provider. Nothing can check that.

> **Nothing of this has ever run anywhere but on one machine, with a local chain as the public register.** CANON can turn a local chain back, so that shows how it works, and not that it protects. The register on mainnet needs a deployment of its own, which nobody has decided on yet.

1. **The register**: a second `CanonRegistry`, only for this. Never use the one in `REGISTRY_ADDRESS`: receipts in it would look like lost outcomes, and stop the keepers. The API refuses that. Its owner allows the publisher's address with `setSigner`.
2. **Each keeper, at its own administrator:**
   - An empty Postgres database. Run `keeper install` with the owner's login in `KEEPER_ADMIN_URL`, then `CREATE ROLE <name> LOGIN PASSWORD '…' IN ROLE canon_keeper_service`. Commands are run as `pnpm --filter @canon/keeper keeper <command>`. Keep the owner's login offline.
   - `KEEPER_NUMBER` (1 or 2), `KEEPER_DATABASE_URL`, `KEEPER_PEER_URL` (the other one), `KEEPER_RPC_URL`, `KEEPER_SIGNER_URL` and `OPERATOR_LIST`. The first one also gets `PUBLISHER_PRIVATE_KEY`. A keeper does not start in production with any key or database of the API's or the checker's in its settings.
3. **Two operators approve a list** with `terms.register`: `contract`, `since` (the block at which to begin reading), `publisher`, `keepers` (both addresses, the first one first), `api` (the address of `ORACLE_PRIVATE_KEY`) and `free` (the address of `FREE_SIGNER_PRIVATE_KEY`). A later list can change the keys, and never leave the register or replace it. If there were payments before, the same list needs `terms.archive`: see [The changeover](#the-changeover).
4. **Set `OPERATOR_LIST` to this list**, for the API, the checker, both keepers, the website, and in your documentation for clients. Set `KEEPER_LIST_FILE` at the first keeper to a file with it, for its first start.
5. Run `pnpm --filter @canon/keeper start` at each, and put TLS in front. What they show is public, so clients can ask them too. Each needs the other one for its first start.
6. Set `KEEPER_URLS` for the API and the checker, the first keeper first. Restart the checker, and then the API.
7. After every later list, one operator runs `operator publish`. After a revocation, set `OPERATOR_LIST` everywhere again, because a client that trusts an older list follows it only by the signatures of the operators in it.

Operators need `KEEPER_URLS`, and `RPC_URL` and `RPC_URL_SECOND`, two providers of their own.

| What happened | What to do |
| --- | --- |
| A keeper or the register cannot be reached | Nobody new is charged. Payments that were made are answered once it is back |
| The publisher's wallet is empty | The same. Alert on its balance |
| One keeper lost its database | `keeper install` in an empty one, then start it. It takes everything over from the other, and checks it |
| `this keeper could not go on`, because of a list to trust | It waits for the list in its `OPERATOR_LIST`. Run `operator publish` |
| The keepers are stopped | See below |
| One operator sees something wrong | `operator stop <reason>`. One is enough |

**When the keepers are stopped**, they record nothing, for as long as two operators have not looked. The reason is in `GET /state`. Find out **what went back in time**, and keep every database as it is.

1. If a keeper has lost entries, look for them in a backup of its database, and at the other keeper. The register shows how many there have to be.
2. If the witness has lost decisions, put them back as in [Stopping payments and putting records back](#stopping-payments-and-putting-records-back).
3. One operator runs `operator reopen`. It lists `decisionsThatTheWitnessLost`, and what is in the register and at no keeper. Such a payment can never get another outcome. Another operator looks for themselves, and runs `operator cosign <file>`. Then the checker compares as well, and signs last.

If the witness lost a decision that the keepers have, the payer still gets the same response: the API gets it from them, once two operators have released the payment.

### The changeover

From `canon/2`, in which one signature was all that a response had, to `canon/3`. **The order matters**:

1. **Release the new clients first**: `@canon/core`, the website and the agents. Old clients refuse the new terms before they sign a payment, so they pay for nothing that they cannot check.
2. Stop the API, and wait until it has nothing open: `refunds` and `witness held` are empty. Payments that are still open afterwards end as refunds.
3. One operator runs `operator archive <file>`. It writes down every old response, and every decision at the witness, and prints the hash. It names what contradicts itself, and repairs nothing. Another one makes the same file from their own copy of the database, and compares the hash.
4. Two operators approve the list with `terms.register` and `terms.archive`, with **new keys** for `api` and `free`. The archive can never be changed again.
5. Publish the archive file, and that list, next to your documentation.
6. Start the keepers, and run `keeper archive <file>` at the first one. Then start the checker and the API. Nobody is charged before the archive is at both.
7. **Destroy the old key**, and only then revoke it with `setSigner(old, false)`.

No old record is changed or signed again, and payers can collect old responses as before. **What this cannot do:** an old client that only verifies goes on believing the old key, even after it was revoked. If somebody steals that key, only an update of the client helps.

### Operators

What one operator asks for and another approves is a message that **both sign with keys of their own**. A login alone approves nothing. The message names the deployment, the chain, the action, its target and content, the history that they looked at, and the list of operators. It counts once, and for an hour at most. The witness checks who, when and where. It cannot check signatures, so the API does before it goes on, and so does every command, each for itself. If one is not valid, the API stops, and stays stopped after a restart.

**The list** names at least three operators, any two of whom can act together. It also holds what they agreed on: CANON's vaults (keep the old ones in it), its tokens, the refund wallet, the price of each endpoint, the discounts, the keys that sign [the history](#the-signed-history), and what is known about the RPC providers. An API whose settings differ from it takes no payments. `OPERATOR_LIST` is the version and hash of a list that you trust. Get it **from the enrolment officer, on another way than the list itself**. Later lists are accepted if they follow from it, and an API needs a newer value only after someone was revoked.

> A signature shows that an enrolled **key** was used. It does not show that two **people** agreed. That three different people hold the keys is for the enrolment officer to make sure of, and nothing here can check it. **No hardware wallet and no managed key service has been tested**, only keys in software.

To start, with an enrolment officer who is not an operator:

1. The officer runs `operator challenge` for each operator, and gives them the number **in person**.
2. Each operator runs `operator enrol <person> <login> <address> <challenge> <deployment>`, signs the `typedData` that it prints on their own device, and gives the officer the result. `witness status` shows the deployment.
3. The officer writes the list: see `firstList` in `apps/api/test/witness/operators.ts` for its form. Each operator may act `from` one time `until` another, at most 90 days later. `recovery` names three more keys, of the officer, of the witness's owner and of whoever deploys. `operator hash <file> --write` checks it, and prints `OPERATOR_LIST`.
4. The officer runs `operator draft start <list> <deployment> <entry> <head>`, with the numbers from `witness status`. **All** operators sign that message.
5. The witness's owner runs `operator establish <message> <list> <person>=<signature> …`.

From then on, `witness confirm` and the other commands save an `approval-….json` file. Sign its `typedData` on your device, compare the digest with one from another machine, and run `operator submit <file> <signature>`. The second operator does the same with `witness approve <number>`, which first checks everything again.

| To | Do |
| --- | --- |
| Add an operator, extend one's time, or change vaults, prices, the refund wallet or the record about providers | Edit a copy of the list: `version` one higher, and `previous` the hash of the newest. One runs `operator propose <file>`, another `witness approve <number> --list <version>:<hash>`, with the hash from the officer. Someone new can approve nothing for 24 hours |
| Change the key that signs the API's history | A new list with another `terms.historyKey`. See [The signed history](#the-signed-history) |
| Stop an operator at once, because a key or login may be lost | **One** other runs `operator suspend <person>`. It holds until there is a new list |
| Revoke one | A new list without them, and with `revoked`: the person, their key, the last entry of the history at which they are trusted, and the list's version. Two **others** have to approve it. What they approved after that entry no longer counts, and everything undecided is held. Then set `OPERATOR_LIST` everywhere |
| Replace operators when no two are left | `witness freeze`, then the three `recovery` keys sign a list, as for the first one, with `recover` instead of `start`. It can change nothing but the operators, who then wait 72 hours |

**Every day, one operator runs `operator audit`**, with their own `RPC_URL`. It compares every decision with the chain, and finds a payment that was called void and was made, or one that was answered or called due for a refund and was never made. `notFinalYet` counts answers whose payment is too recent to say. With `--freeze` it stops everything if one is wrong. If a payment was falsely called void, `witness disprove <key>`, which takes two, makes a refund of it possible. The decision itself stays as it was. An audit finds a false decision **afterwards**. It prevents none.

**The RPC providers.** `rpc` in the list says what is known about how independent they are, for 90 days at most:

| `level` | What it means | In production |
| --- | --- | --- |
| 0 | Nothing is known | No new charges, and nothing is called void, registered late or refunded |
| 1 | Two companies stated in writing that they share no nodes. `record` is the hash of their answers | No new charges on mainnet. The rest is possible |
| 2 | One of the two is a node of your own, with its own source of blocks | Charges are possible |

The software takes the operators' word for this. **No two real providers have been shown to be independent yet**, so today the level is 0.

### The signed history

The API and the [payment checker](#the-payment-checker) sign each entry that they add to the witness, each with a key of its own: who adds it, the deployment, the chain, the entry's number, the hash of everything before it, its own hash, and the time. The witness only keeps the signature. Both programs at each start, and every operator's command, check all of them from the first entry on.

**A signature shows that the API proposed an entry. It is no proof that anyone paid**, and an API that was taken over can sign something false. `operator audit` compares with the chain.

The key belongs in a service of its own. `HISTORY_SIGNER_URL` gets `{"typedData": …}` by POST, with `HISTORY_SIGNER_TOKEN` as a bearer token, and answers `{"signature": "0x…"}` within 3 seconds. Let it sign nothing but `CANON history` messages of your deployment. If it fails, nothing is recorded, and paid calls go on when it answers again. **Only a stand-in on the same machine has been tested**, and no managed key service.

- **To start**, put the key's address in the list as `terms.historyKey`. A later list can change it, and not remove it. Entries from before the first list with a key stay as they are, and count as "unsigned, adopted at baseline": nobody can show afterwards who wrote them.
- **To change the key**, two operators approve a list with the new address. The API then stops until its service signs with the new key. What the old key signed before that entry stays valid, and it can sign nothing after it. If a list is approved and the service is not changed yet, nothing is lost: paid calls wait.

**Keep a copy of your own.** At least once a day, each operator runs `witness export <file>`, signs the `typedData` in it on their device, and adds the result with `witness export <file> --signature <signature>`. Keep it where nobody else can change it, and set `OPERATOR_COPY` to the newest one.

| Command | What it shows |
| --- | --- |
| `witness verify <file>` | Whether a copy is genuine: the hashes, every approval, every signature of the API, and yours. It needs `OPERATOR_LIST` and no database |
| `witness compare <file>` | What the copy has that the witness lost or changed, and what is new since |

Everything that is left can be genuine and still not be all: if the end of the history is cut off, only a copy shows it. While the witness has less than your `OPERATOR_COPY`, the commands let you approve nothing but an import. This helps as long as someone has a newer copy. It does not replace a record that nobody at CANON can change (M11).

### Stopping payments and putting records back

`witness freeze` ends the API's right to decide, holds everything undecided, and lets no API begin again. One person can do it, because it only stops things. Calls that nobody pays for go on. Everything after it takes two people:

1. **Keep both databases as they are**, and find out what happened. Nothing below repairs a cause.
2. **If the witness lost records**, one person runs `witness import`. It proposes every payment, decision and correction that the primary database has a copy of. The other runs `witness approve <number>`. That command makes the same list from the second person's own `DATABASE_URL`, and refuses unless the two are the same. So the second person should use **another copy**, for example a restored backup, or a file that `witness records` printed earlier, with `--from <file>`. An export works as well. With the same database, two people have looked at one source. What is put back has to be signed by the API's key, and by the checker's since there is one. Two operators cannot add a record that they never signed.
3. **One person runs `witness resume`, and the other approves.** Then an API that was waiting starts by itself. One whose log says `halted` has to be restarted.

An import is all or nothing. One record that contradicts what is there refuses all of them, and nothing is ever overwritten. Afterwards every undecided payment is held as `quarantine` and needs a `release` of its own, and new payments are refused for up to 16 minutes. An approval counts only for the exact history that was looked at, so if anything changed in between, ask again.

An import does not put back that two operators had given up a response with `refunds close`, or what the checker had found. Such a payment comes back held, and has to be released and closed again. That is safe, because nothing was decided, and the checker looks again.

If the primary database's copy differs from the witness after an import, the API starts a new copy by itself, but only if two operators approved an import since the two parted, and the witness now has every record of the old copy.

### Late registration

CANON writes a payment down in its own database first, and then at the witness, before anyone is shown it. If it stops between the two, the witness does not know the payment. It normally expires unused. But whoever holds it can still submit it, and then CANON was paid for a call that nobody may decide about.

CANON looks for such payments on every retry, and in the background. **The [payment checker](#the-payment-checker) registers one late only if its two RPC providers agree** that a finalized block has exactly this payment: the same payer, recipient, token, amount and authorization, in the same transaction and block. Then the payment is on `witness held` as `unregistered`, with its transaction, log index, block and block hash.

The API can only ask for this, and has no function for it at the witness. Nobody **can check that two providers are independent**: two companies can resell the same nodes. While the checker is gone nothing is registered late, and such payments are only reported.

Late registration decides nothing. A late payment stays held, whatever `confirm` says and however often anything restarts, until two operators release it:

1. Look at the transaction yourself, in a block explorer or with a third provider. Do not rely on the evidence that CANON saved.
2. Find out whether this payment was **ever answered or refunded**. Look in the logs, in backups of both databases, and for transfers from the refund wallet to the payer. If either database was restored, a decision may have been lost, and nothing in the software can show it.
3. Only if you are sure that it was not: one person runs `witness release <key>`, and another `witness approve <number>`. If you are not sure, leave it held.

Then the payer gets the response by sending the same request again. If nobody collects it within 30 days, a refund becomes due. The 30 days stand still while any payment is held. For a late one they begin when it is registered. Two operators can end them early with `refunds close`, but not while the payment is held.

| The log says | What to do |
| --- | --- |
| `a payment was taken that the witness did not know` | Follow the steps above |
| `a payment is not registered, and cannot be now: …` | Nothing was recorded. The providers contradict each other, one did not answer, or the checker is gone. CANON tries again by itself. If it goes on, find out which provider is wrong |
| `contradicts its record at the witness` | Nothing was changed. Find out why before you release or close anything |

A payment that CANON's own database does not have is never registered. `refunds reconcile` lists transfers that no payment on record explains.

### Upgrading the witness

The witness has a version, and an API works only with the version that it was made for. Any other one can start no epoch, so it can record and decide nothing. A release that needs a new version says so here.

| Version | File | What it adds |
| --- | --- | --- |
| 1 | `witness/schema.sql` | The witness as first released |
| 2 | `witness/upgrades/0002_version.sql` | The version itself, and the check of it |
| 3 | `witness/upgrades/0003_late_registration.sql` | [Late registration](#late-registration). An ordinary registration must now match the terms on record too |
| 4 | `witness/upgrades/0004_freeze.sql` | [`freeze`, `import` and `resume`](#stopping-payments-and-putting-records-back) in place of `quarantine`. Giving up a response takes two operators. The API can call no held payment void, and decides no refund before the witness's own clock has counted 30 days |
| 5 | `witness/upgrades/0005_operator_signatures.sql` | [Operators](#operators) sign what they approve, with keys on a list. Nothing works before the first list is in force. Once it is, there is no way back to version 4, which knows no signatures |
| 6 | `witness/upgrades/0006_signed_history.sql` | [The API's signatures](#the-signed-history). The API waits until operators approve its key in a new list. Once it has started, there is no way back to version 5 |
| 7 | `witness/upgrades/0007_checker.sql` | [The payment checker](#the-payment-checker). The API only proposes. It waits until operators approve the checker's key as `terms.checker` in a list, and until the checker runs. Once either of them recorded anything, there is no way back to version 6, in which the API decides alone |

**Never reinstall a witness to upgrade it.** That loses every decision, and its identity.

> This procedure has been tested on Postgres 16 with made-up records, and with payments that the release before it made on a local chain. **It has never been used on a real witness or at a managed database provider.** That it worked in these tests does not show that it is safe there. Rehearse it on a copy of yours.

`WITNESS_ADMIN_URL` is the owner's login, and `DATABASE_URL` the primary database. Every command opens the primary database, which applies its migrations. These only add to it, and the release before still works with them.

1. **Stop the API**, and wait 10 seconds.
2. **Back up both databases**, and restore both somewhere else. Keep the backups after the upgrade.
3. **Rehearse on the copies.** Run `witness digest`. It checks every record against the history, and prints the `digest` of all of them. Then run `witness upgrade --rehearsal --digest <digest>`, and `witness downgrade --rehearsal`. `witness digest --until <seq>`, with the `seq` that the first digest showed, gives the same digest again. `--rehearsal` works without a standby, and is refused on the server that operators confirmed last.
4. **On the real one, run `witness upgrade --check`.** It does everything and undoes it.
5. **Run `witness upgrade --digest <digest>`**, with the digest from step 3. It is refused if the records are not exactly the ones that you rehearsed with.
6. **Confirm.** If the witness had no list of operators, put the [first one](#operators) in force. If the list has no `terms.historyKey` or no `terms.checker`, approve one that has both. Then one operator runs `witness confirm` and another `witness approve <number>`. Nothing works before, and what was asked for earlier no longer counts.
7. **Start the payment checker, and then the new API.** What is undecided is held, as after every restart, and needs a second `confirm`.

The upgrade is one transaction, with all tables locked. It checks the whole history and every record before and after, and undoes itself unless each earlier value is still the same. If the connection is lost, look at `version` in `witness status`: it is either the old version or the new one, never something between. Then run it again.

**If a record contradicts the history, every command only reports it.** None repairs it. Find out why first, because the record may be the evidence of a lost decision or of someone's change.

To go back:

| When | How |
| --- | --- |
| Before the new API was started | `witness downgrade`. It keeps every record. Then `confirm` and `approve` with the commands of the earlier release |
| After it recorded anything | **Not at all.** The command refuses. Fix the problem in a new release |
| By restoring a backup | **Never as a way to undo an upgrade.** It loses every decision made since. If it happened, see [Stopping payments and putting records back](#stopping-payments-and-putting-records-back) |

Whoever has the owner's login can bypass all of this. The digest proves that the upgrade changed nothing. It does not prove that nobody changed the records before.

### Running several API instances

**Only one instance can take paid calls.** The witness gives one instance at a time the right to decide. A second one answers paid calls with an error until the first has stopped or lost that right, about 10 seconds after a crash. Route paid calls to one instance, and keep the other as a standby. A takeover counts as a restart, so it needs the same confirmation.

**For strict tier priority, run one active API instance.** Raise `MAX_CONCURRENT_READS` as far as your RPC provider allows, and keep a second instance only as a standby.

What each part does when several instances run behind a load balancer:

| Part | Shared? | Effect |
| --- | --- | --- |
| Receipts, payments, caller nonces | Yes, with Postgres | Safe. One payment or nonce works once across all instances |
| Priority queue | No | Each instance orders only its own requests. A public request at an idle instance runs before a top-tier request waiting at a busy one |
| `MAX_CONCURRENT_READS`, `READ_QUEUE_SIZE` | No | Multiplied by the number of instances. The RPC can receive that many more reads |
| `MAX_CONCURRENT_PROVIDER_READS` | No | Multiplied by the number of instances. The SEC, Finnhub and Twelve Data each have a limit on your account or address |
| Rate limits | No | A caller spread over N instances can reach up to N times its limit |
| Tier cache | No | Each instance can use a tier for up to 10 seconds after unstaking |
| Paid calls and interrupted payments | One instance at a time | The one that holds the witness's lease |
| Scheduled checkpoints | No | Run them on one instance only |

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

Set `NEXT_PUBLIC_API_URL`, `NEXT_PUBLIC_CANON_SIGNER` (the signer of **free** responses), `NEXT_PUBLIC_OPERATOR_LIST` and `NEXT_PUBLIC_CANON_VAULT` before building, because they are compiled in. Without the list the page never calls a paid response valid. It looks up payments at `NEXT_PUBLIC_RPC_URL`, which should be another provider than the API's. The page signs payments only to that vault, in USDG on Robinhood Chain, and up to `NEXT_PUBLIC_MAX_USDG_PER_CALL`, whatever the API answers. Without the vault it signs none.

```bash
pnpm --filter @canon/core build && pnpm --filter @canon/web build && pnpm --filter @canon/web start
```

## 6. Confirm

1. Open `/v1/oracle/info`. `signer.authorizedOnchain` should be `true`.
2. Open `/health`. `payments` should be `ready`.
3. Run `pnpm demo` with a funded agent wallet. **This spends a small amount of USDG.**

## Changing the signer

**For paid responses**, the operators' list says whose signature counts:

1. The owner calls `setSigner(newSigner, true)`, if the key also sends checkpoints.
2. Two operators approve a list with another `terms.register.api`, and one runs `operator publish`. Change `ORACLE_PRIVATE_KEY` for the API and `RESPONSE_SIGNER` for the checker, and restart both. Old responses stay valid, because the keepers and the register have them. A leaked key alone can make no new one.
3. Call `setSigner(oldSigner, false)`. If the key has leaked, do this first.

**For free responses**: a list with another `terms.register.free`, then `FREE_SIGNER_PRIVATE_KEY`, `NEXT_PUBLIC_CANON_SIGNER`, and the address in your documentation. Whoever has a leaked one can sign free responses until each client has the new address.

## Refunds

**Refunds are switched off in production.** The code refuses to prepare one on anything but a local test chain, and no setting changes that. **Before launch**, they need:

1. a refund wallet that is a multisig contract with at least 3 owners, of whom at least 2 sign;
2. a test of that exact kind of multisig, with its real signatures, against the real USDG contract on a private copy of the chain. So far only a mock has been tested. **Use a separate multisig for this, with owners made for the test.** A private copy has the same chain id, so a signature by the real refund wallet would be valid on mainnet too;
3. a reviewed code change that switches them on.

Until then a refund that is due stays due. The software keeps the evidence, and never sends money.

**When one is due.** Only if a call was paid for, no response was ever delivered, and the witness has decided on a refund. After that decision no response can be delivered. Retries can collect the response for 30 days, as soon as the fault is fixed, and then the API decides. That time stands still while operators have to look at the payment. Two operators can end it earlier: one runs `refunds close <id>`, and another `witness approve <number>`. Then the payment checker decides as soon as a finalized block shows that it was paid, whether or not the API runs. No refund is due for a response that was signed but not collected in time.

**Who owes it.** The operator of the API that took the payment, from the refund wallet. The amount is exactly what was paid, in USDG on the same chain, to the address that paid. Never send it anywhere else, whoever asks: the payer's address is the only proven identity.

**What the tools check.** A refund mirrors exactly one finalized transfer into a vault of CANON, back to the same payer, in the same token and amount. `refunds request`, `witness approve`, `refunds prepare` and `refunds sign` each look for that transfer themselves, by the payment's key at the witness and through **your own** `RPC_URL`. The amount is the one that came in, whatever was registered. They refuse if the vault or the token is not on the list of [operators](#operators), if the chain shows something else, or if the primary database does. So a payment that was made up in either database gets no refund. This protects only people who use these commands, with settings of their own.

**What counts as paid.** Only a finalized block that holds exactly this transfer, made with exactly this refund's authorization. A transaction's success proves nothing, because USDG also reports success when it does nothing. Neither does an operator's word.

| State | Meaning | Next |
| --- | --- | --- |
| `refund_due` | Decided by the witness | One person runs `refunds request <id>`, and another `witness approve <number>` |
| `approved` | Agreed by two people, and not on record at the keepers yet | One runs `operator record <payment key>`, and another `operator cosign <file>`. Both look at the payment again. From then on no response can count for it |
| `approved`, and on record | In the public register, in a finalized block | `refunds prepare <id>` prints what the multisig's owners sign. `refunds sign <id> <signature>` checks it, and prints what to submit |
| `signed` | It can be on the chain from now on | Anyone submits it. Submitting it again is safe |
| `sent` | Somebody says that they submitted it | Nothing depends on this. It is a note |
| `refunded` | A finalized block shows it | Done |
| `investigate` | The authorization was used up, without that transfer | Find out who made the multisig sign something else. Nothing further happens by itself |

- **`paid_otherwise`** in `refunds list` means that the payer used the authorization to send CANON another amount than was agreed. Money came in, so CANON never says that nothing was charged. It delivers nothing. Two operators can end it with `refunds close`, and then what came in is due for a refund.
- `refunds check` compares every open refund with the chain. A refund that was only marked as `refunded` is reported and put back, and a real one is still possible. An authorization that expired unused, in a finalized block, can be prepared and signed again.
- Each payment has one refund nonce for ever, made from its own data. So USDG itself refuses a second refund, even if every record was lost. That protects **one wallet**. So the wallet is part of the list of operators. A list with another one is refused while anything that the old one signed can still be paid. After the change, no refund is prepared for a day, and none that an old wallet has paid.
- **Each owner of the multisig checks what they are to sign**, on a machine of their own: `operator check-refund <typed data file> <payment key> <transaction hash of the payment> <list file>`. It needs only the list, `OPERATOR_LIST` and an `RPC_URL`, and nothing from CANON's servers. It shows that this returns one finalized payment, whole, to whoever made it. With `KEEPER_URLS` and `RPC_URL_SECOND` it also shows that the refund is in the public register, and that no response came before it. **Nothing forces an owner to check**: the multisig does not know any of this.
- **A payer who can prove that their response cannot be read** gets a refund on record at the keepers. Showing it gives away the retrieval nonce of that one payment. **The witness cannot approve the payout yet**, because its decision is a response, and that needs a change to the witness. Until then such a case stays open, and nothing is paid.
- If the code of the USDG contract changes, refunds stop until someone has reviewed it, and has updated `REVIEWED_USDG_CODE` in `packages/core/src/chain/evidence.ts`. The payment checker then confirms nothing either.
- `refunds` lists every case with its evidence. `refunds reconcile <pay-to address> <first block>` lists transfers to CANON that no payment on record explains. Run it after any loss of data. A payment by a stranger looks the same as one that was forgotten, so it only lists them.
- All commands are run as `pnpm --filter @canon/api refunds <command>`. None holds a key or sends a transaction.

Alert on the log message `refund due`, and run `refunds` weekly. A `settled` row more than a few minutes old means that the payer has not come back, that signing fails, or that it is held. Decide how quickly you pay refunds, and publish that with your terms.

## Retention and backups

[Retention](ARCHITECTURE.md#retention) lists what is stored and for how long. Paid responses are stored unencrypted while they are kept, and the database holds payer addresses. Restrict access to it, encrypt the disk, and expire backups, because a backup outlives these limits.

After restoring any backup, of the primary database or of the witness, follow [The witness](#the-witness) before confirming anything. Payments made since the backup are never charged or answered a second time, but some may need an operator, and responses whose text was lost cannot be delivered again.

## Upgrading from canon/1

The migration runs at startup and keeps old rows. Back up the database first, because it is not reversible. Old paid receipts stay, but their responses cannot be fetched. Any payment that was interrupted is checked against the chain again, and becomes a refund that is due if it was paid. An earlier `CanonRegistry` cannot verify `canon/2`, so deploy the new one. Clients must send a retrieval nonce with every payment.

## Upgrading to finality checks

The migration `0002_finality` adds one column at startup. Older paid receipts are then checked once against the chain, in batches of up to 1,000 every 30 seconds. The RPC must support the `finalized` block tag.

The migration `0003_moved_payments` adds one more column, which stays empty unless a reorganization moves a payment. CANON now sets `statement_timeout` and `idle_in_transaction_session_timeout` when it connects to Postgres. A connection pooler has to accept these; none has been tested.

## Upgrading to phase 2

The migrations `0004` to `0008` run at startup and add tables and columns. Back up first. Clients must make payments with `createCanonPayment`, because the nonce now names the deployment. Payments that were open before the upgrade are not known to the witness, so finish them first: turn payments off with `X402_ENFORCE=false`, wait until `refunds` lists nothing open, and then set `WITNESS_DATABASE_URL`. This order has not been tested on a real deployment, because none is known.

## Upgrading to phase 2.2

The migrations `0009_witness_identity` and `0010_held_since` each add one column at startup: which witness the database was used with, and since when a payment is held. Set `RPC_URL_SECOND` as well. If there is a witness already, follow [Upgrading the witness](#upgrading-the-witness).

## Upgrading to phase 2.3

The migration `0011_paid_otherwise` adds one column at startup. The witness needs version 6, and the API a [service that signs its history](#the-signed-history): follow [Upgrading the witness](#upgrading-the-witness). Operators need [keys and a list](#operators), and `OPERATOR_LIST` takes the place of `X402_PREVIOUS_PAY_TO` and `REFUND_WALLET_ADDRESS`. Give operators logins of their own to the primary database. Clients must pass `payTo` to `createCanonPayment`, and the website needs `NEXT_PUBLIC_CANON_VAULT`. Responses are now kept for 30 days instead of 5 minutes, so the database grows by the responses of 30 days, and holds them unencrypted.

The payment checker came after that: the witness needs version 7, and the API needs a running [checker](#the-payment-checker), `CHECKER_URL`, `CHECKER_TOKEN` and a `FREE_SIGNER_PRIVATE_KEY`. The API no longer uses `RPC_URL_SECOND`. Free responses now have another signer than paid ones: `/v1/oracle/info` shows both.

Then came the keepers, and `canon/3`. The migration `0012_keepers` adds two columns at startup: in which format each receipt was signed, and what the keepers signed about a payment. Older rows keep every value. The witness stays at version 7. Follow [The keepers](#the-keepers) and [The changeover](#the-changeover). Paid calls need `KEEPER_URLS` in production, and clients `verifyPaidResponse`.

## Moving from SQLite to Postgres

Set `DATABASE_URL` and restart: tables are created at startup. Existing SQLite rows are not copied, so first wait until no payment is unresolved and `refunds` lists nothing open. Receipts already checkpointed remain provable only from the old database, so keep it or copy the rows across.
