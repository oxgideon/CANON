# Readiness

Last checked on 2026-12-24. **No contract has been deployed to mainnet, and no mainnet transaction has been sent.**

## Verdict

The code is ready for a small, supervised launch once the items under [Before launch](#before-launch) are done. It is not ready to hold significant value, because the contracts have not been audited.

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
| Web2 normalizer | A live JSON document was fetched by URL, normalized and signed |
| Demo agents | Both completed on live data, with payments off |
| Dashboard | Quote, DEX and wallet requests ran in a browser, and their signatures verified there |
| Deployment | `Deploy.s.sol` simulated with all three contracts, using WETH as a stand-in staking token: about 4.8 million gas, 0.0002 ETH at the gas price then |

### On a private copy of mainnet (`pnpm check:fork`)

A payment through the real USDG contract reached the fee vault, the paid response verified, and the same payment was refused a second time. The vault's `totalFeesCollected` matched our ledger before any routing. The oracle signer committed the checkpoint, and `verifyReceipt` proved the receipt.

### Automated tests

| Suite | Tests |
| --- | --- |
| Contracts (Foundry) | 33 |
| Core | 48 |
| API, on a local chain with a mock USDG and test pools | 74 |

`pnpm typecheck` and `pnpm build` also pass.

## Not verified

- **Payments on mainnet.** Only on local chains and the private copy.
- **Any hosted facilitator.** Hosted mode is not ready to rely on. Our HTTP client and failure handling are tested against the official facilitator code on a local server, which does not show that any hosted service supports USDG on this chain. An earlier version of this page claimed such a local test before one existed. Self-hosted settlement is tested.
- **SEC EDGAR, Finnhub and Twelve Data live.** Their parsers are tested on sample documents.
- **A real Postgres server.** The queries are tested on PGlite, which is Postgres compiled to WebAssembly.
- **Load.** The public RPC is rate-limited, and Robinhood does [not recommend it for production](https://docs.robinhood.com/chain/connecting/).
- **The Chainlink feed addresses against Chainlink's own list.** They come from third-party references. Each read checks the feed's description.

## Needs credentials or a decision

| Item | Setting | Without it |
| --- | --- | --- |
| Oracle signing key, with a little ETH to send checkpoints | `ORACLE_PRIVATE_KEY` | A temporary key is used; production refuses to start |
| Owner multisig, treasury, funded deployer | See [Deployment](DEPLOYMENT.md) | No registry or fee vault |
| Facilitator: hosted, or a wallet with ETH | `X402_FACILITATOR_URL` or `X402_FACILITATOR_PRIVATE_KEY` | No paid calls |
| Staking token | `STAKING_TOKEN_ADDRESS` | Every caller is in the public tier |
| Production RPC | `RPC_URL` | Uses the rate-limited public one |
| SEC contact | `SEC_USER_AGENT` | EDGAR requests return an explicit error |
| Quote provider keys | `FINNHUB_API_KEY`, `TWELVE_DATA_API_KEY` | Quotes only for AAPL, NVDA and TSLA |

## Before launch

1. Have the contracts audited.
2. Provide the credentials above and use a multisig as contract owner.
3. Deploy, then follow [Confirm](DEPLOYMENT.md#6-confirm), including one real payment of a small amount.
4. Check the data providers' terms. Some restrict reselling their data.
5. Add monitoring for `/health`, the gas wallets and checkpoint age.

## Known limits

- **Trust.** A signature proves what CANON reported, not that the source was right.
- **Stock Token prices are per token, not per share.** They include reinvested dividends. `basis` and `uiMultiplier` say so in each response.
- **Quotes are marked stale after 24 hours.** Stock feeds follow market hours, so weekend and holiday quotes will be stale. The sequencer uptime feed is not checked.
- **EIP-7702 wallets.** Payments are refused if the payer's wallet has delegated code that does not accept the signature.
- **Empty pools** are listed with a null price.
- **Small pools** are listed at their own price, which can be far from the market. Use `reference`, which is the deepest pool whose balance is known.
- **Aero and Ramses stable-curve pools** are not read. Ramses v3 spacings enabled after 2026-12-24 need a code change.
- **A leaked oracle key** can also commit false checkpoints until the owner revokes it.
- **No unstaking delay** means one stake can be moved between wallets, giving each a tier for up to 10 seconds.
- **The envelope format is our own design.** The original brief's field list was not available, so it has not been compared with `canon/1`. See [Canonical envelope](ENVELOPE.md#status-against-the-brief).
- **Rate limits and the priority queue** are per API instance. Run one active instance for strict tier priority. See [Running several API instances](DEPLOYMENT.md#running-several-api-instances).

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
