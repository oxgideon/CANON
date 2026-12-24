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
| Wallet and transaction reads | Balances read, and a live swap decoded |
| Web2 normalizer | A live JSON document was fetched by URL, normalized and signed |
| Demo agents | Both completed on live data, with payments off |
| Dashboard | Quote, DEX and wallet requests ran in a browser, and their signatures verified there |
| Deployment | `Deploy.s.sol` simulated without staking: about 3.4 million gas, 0.00014 ETH at the gas price then |

### On a private copy of mainnet (`pnpm check:fork`)

A payment through the real USDG contract reached the fee vault, the paid response verified, the same payment was refused a second time, and the receipt was checkpointed.

### Automated tests

| Suite | Tests |
| --- | --- |
| Contracts (Foundry) | 28 |
| Core | 45 |
| API, on a local chain with a mock USDG | 50 |

`pnpm typecheck` and `pnpm build` also pass.

## Not verified

- **Payments on mainnet.** Only on local chains and the private copy.
- **A hosted facilitator.** Self-hosted settlement is tested. Hosted settlement is tested only against a local stand-in.
- **SEC EDGAR, Finnhub and Twelve Data live.** Their parsers are tested on sample documents.
- **A real Postgres server.** The queries are tested on PGlite, which is Postgres compiled to WebAssembly.
- **Load.** The public RPC is rate-limited, and Robinhood does [not recommend it for production](https://docs.robinhood.com/chain/connecting/).
- **The Chainlink feed addresses against Chainlink's own list.** They come from third-party references. Each read checks the feed's description.

## Needs credentials or a decision

| Item | Setting | Without it |
| --- | --- | --- |
| Oracle signing key | `ORACLE_PRIVATE_KEY` | A temporary key is used; production refuses to start |
| Owner multisig, treasury, funded deployer | See [Deployment](DEPLOYMENT.md) | No registry or fee vault |
| Facilitator: hosted, or a wallet with ETH | `X402_FACILITATOR_URL` or `X402_FACILITATOR_PRIVATE_KEY` | No paid calls |
| Checkpoint key with ETH | `CHECKPOINT_PRIVATE_KEY` | Receipts are not anchored onchain |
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
