# KYRO

KYRO is a data oracle for Robinhood Chain agents. It turns web documents, stock quotes and onchain state into typed JSON, signs every response, and can charge for each call in USDG over x402. The same operations are available over REST and MCP.

## Quick start

Requires Node 22.21 or later and pnpm 10. The Solidity toolchain installs from npm with everything else.

```bash
pnpm install
cp .env.example .env
pnpm dev            # API on :4000, dashboard on :3000
```

With an empty `.env`, the API reads Robinhood Chain mainnet, charges nothing, and signs with a temporary key.

To try payments, staking and checkpoints without real funds, run everything on a throwaway local chain, with the witness, the payment checker and both keepers. It uses the real contracts with test prices, and needs the programs of a Postgres 16 server:

```bash
pnpm stack:local    # API on :4000, and prints the command to run the demo agents
```

This chain has the same ID as Robinhood Chain, so a payment signed here could count there too. **Never use a wallet that holds real USDG with it.** To see the banner on the website, set `NEXT_PUBLIC_TEST_ENVIRONMENT=true`.

To show it to people elsewhere, behind a password and on a chain with an ID of its own, use `pnpm stack:staging`: see [docs/STAGING.md](docs/STAGING.md).

## Layout

| Path | Contents |
| --- | --- |
| `packages/core` | Envelope format, signing and verification, document normalizers, chain readers, quote adapters |
| `apps/api` | Fastify REST API, MCP server at `/mcp`, x402 payments, receipts, checkpoints |
| `apps/checker`, `apps/keeper` | The payment checker and the keepers, which run apart from the API |
| `apps/web` | Next.js dashboard, sandbox and documentation |
| `packages/contracts` | `CanonRegistry`, `CanonFeeVault`, `CanonStaking`, tests and deployment script |
| `packages/demo-agents` | Market sentinel (MCP) and treasury auditor (REST) |

Brand files are in `apps/web/public/brand`: the white symbol for dark backgrounds, the lime one for light backgrounds, and the app icon.

The technical names still say `canon`, from before the product was called KYRO: the packages `@canon/*`, the contracts, `X-Canon-*` headers, `CANON_*` settings, MCP tools, and the names inside signatures, such as `CANON` and `CANON payment/2`. Responses that were already signed, and clients that check them, depend on these.

## Verify a response

What to check depends on whether **you** paid. For a free call:

```ts
import { verifyCanonicalEnvelope } from "@canon/core/verify";

const check = await verifyCanonicalEnvelope(envelope, TRUSTED_SIGNER, { expectedChainId: 4663 });
if (!check.valid || check.expired) throw new Error(check.reason ?? "expired");
```

`TRUSTED_SIGNER` must come from your own configuration, never from the response. For a paid call one signature proves nothing:

```ts
import { followLists, verifyPaidResponse } from "@canon/core/register";

const rules = await followLists(OPERATOR_LIST, lists); // The lists are at /v1/operators. You trust only the one that you know.
const check = await verifyPaidResponse(response, { rules, client, payer, endpoint: "/v1/quote" }); // `client` is your own provider.
if (check.status !== "valid") throw new Error(check.reason);
```

It checks that the API, the payment checker and two [keepers](docs/ARCHITECTURE.md#the-keepers) signed the same thing, that it is in the public register, and that the chain shows your payment. Without a connection to the chain it says `payment not verified`, and never `valid`.

Neither shows that the data is right. [What the signature proves](docs/ENVELOPE.md#what-the-signature-proves) has the details.

## Pay for a response

Payments need `createCanonPayment` from `@canon/core/pay`. It ties the payment to this API and to a random secret of yours, which goes in `X-Canon-Retrieval-Nonce`. You tell it which vault you mean to pay, from your own configuration, and it signs for no other. Ordinary x402 clients are refused before their payment is submitted. If the reply is lost, repeat the same request with the same payment and secret: you get the same response and are not charged again. [Payments](docs/ARCHITECTURE.md#payments) explains the rules.

## Commands

| Command | Does |
| --- | --- |
| `pnpm typecheck`, `pnpm build`, `pnpm test` | Checks, builds and tests every package |
| `pnpm test:contracts` | Foundry tests only |
| `pnpm check:live` | Checks each external assumption against the configured network. Read-only |
| `pnpm check:fork` | Pays with the real USDG contract on a private local copy of the chain. Sends nothing to mainnet |
| `pnpm demo` | Runs both agents against `CANON_API_URL` |
| `pnpm --filter @canon/api refunds` | Lists paid calls that were never answered, and prepares and checks their refunds. Sends nothing, and is switched off in production |
| `pnpm --filter @canon/api operator` | Who the operators are, what they sign, and their daily check of every decision against the chain. See [Operators](docs/DEPLOYMENT.md#operators) |
| `pnpm --filter @canon/api witness` | For the operators of [the witness](docs/ARCHITECTURE.md#the-witness), which holds the final decision about each payment |
| `pnpm --filter @canon/checker start` | The [payment checker](docs/ARCHITECTURE.md#the-payment-checker), without which the API can decide nothing about a payment |
| `pnpm --filter @canon/keeper start` | One of the two [keepers](docs/ARCHITECTURE.md#the-keepers), without which no paid response counts |
| `pnpm --filter @canon/api checkpoint` | Commits waiting receipts to the registry. Sends a transaction |

## More

- [Architecture](docs/ARCHITECTURE.md): envelope, payment flow, trust model and design decisions
- [Canonical envelope](docs/ENVELOPE.md): exact format, rationale and test vector
- [Deployment](docs/DEPLOYMENT.md): contracts, API, web app, refunds and Postgres
- [Security findings](docs/SECURITY.md): the review of this code, and the status of each finding
- [Readiness](docs/READINESS.md): what has been verified, what has not, and what needs credentials
