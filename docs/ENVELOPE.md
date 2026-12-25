# Canonical envelope

Every data response is a `canon/3` envelope. This page gives its shape, how to verify it, and what the signature does and does not prove. The schema is `envelopeSchema` in `packages/core/src/envelope.ts`, and `/openapi.json` publishes it with the shape of `data` for each endpoint.

## Fields

All fields are required, and no others are allowed. A response to a paid call has one more part next to them, [`release`](#a-paid-response).

| Field | Meaning |
| --- | --- |
| `schemaVersion` | `"canon/3"` |
| `endpoint` | The operation, as its REST path, for example `/v1/quote`. MCP tools use the same value |
| `sourceType` | `web`, `onchain` or `inline` if every entry of `sources` has that type, else `mixed` |
| `request` | The inputs that were used, with defaults filled in. An inline document is replaced by its hash |
| `sources[]` | Every source that contributed; see below |
| `observedAt`, `maxAgeSeconds`, `isStale` | Freshness; see below |
| `data` | The result. Quantities are `{decimal, units, decimals}`, and all other fractions or large numbers are decimal strings |
| `validation` | `status` (`passed` or `passed_with_warnings`), the `checks` that ran and passed, and `warnings` (`code`, `message`, `field`). A failed check returns an error, never an envelope |
| `attestation` | Who signed what, when, and for which payment; see below |

| `sources[]` | Meaning |
| --- | --- |
| `name`, `locator` | What was read, and where. Credentials are removed |
| `type` | `web` (fetched over HTTPS), `onchain` (read at one block), `inline` (supplied by the caller, so CANON did not retrieve it) |
| `role` | `data`, or `lookup` for a source used only to find the data, such as the SEC ticker directory |
| `fetchedAt`, `latencyMs` | When CANON had it, and how long that took |
| `observedAt` | When the source says it was true. Null if it does not say |
| `maxAgeSeconds` | How old this source may be before it is stale |
| `blockNumber`, `contentHash` | The block, or the keccak256 of the document |

A source that failed or was skipped is not listed. It appears as a warning.

| `attestation` | Meaning |
| --- | --- |
| `chainId`, `signer` | Compare `signer` with one you already trust |
| `payloadHash` | keccak256 of the RFC 8785 form of everything outside `attestation` |
| `nonce` | Random, or your own `X-Canon-Nonce` |
| `paymentTransactionHash` | The confirmed USDG payment. Null if none was taken |
| `paymentAuthorizationNonce` | The payer's EIP-3009 nonce, which picks out one payment in a transaction that holds several. Null if none was taken |
| `issuedAt`, `expiresAt` | Whole seconds, such as `2026-01-02T03:04:05Z`, because whole seconds are what is signed |
| `signature` | 65 bytes, low-s form only |

## Freshness

Only sources with `role: "data"` count. A lookup affects neither the times compared nor the moment they are compared at.

- `asOf` is the latest `fetchedAt` among the data sources.
- A data source is stale if its `observedAt` is null, or if `asOf` is later than `observedAt + maxAgeSeconds`.
- `isStale` is true if any data source is stale.
- `observedAt` and `maxAgeSeconds` at the top are copied from the limiting source: the first data source with no time, or else the one that goes stale first. So `isStale` is true exactly when the top-level `observedAt` is null or `asOf > observedAt + maxAgeSeconds`.

Everything needed is signed, so anyone can repeat this. `verifyCanonicalEnvelope` does, and refuses an envelope whose summary does not follow from its sources. It also returns `staleNow`, the same rule at the current time.

A missing time always means stale, never fresh. A time more than five minutes after `fetchedAt` is treated as missing and reported as the warning `source_time_in_future`. `sourceType` is not a freshness field, so it does count lookups. No endpoint combines source types today, so `mixed` does not occur yet, but the format, the verifier and the tests cover it.

## Verifying

What to check depends on **what you did**, never on what the response says about itself. If you paid, go to [A paid response](#a-paid-response). One signature shows nothing about a paid call.

### A free response

1. Take `attestation` out (and `release`, if there is one) and hash the RFC 8785 form of the rest with keccak256. It must equal `payloadHash`.
2. Recover the signer of this EIP-712 message in the domain `{name: "CANON", version: "3", chainId}`. Times are Unix seconds, and null is 32 zero bytes:
   `CanonAttestation(bytes32 payloadHash,string endpoint,bytes32 nonce,bytes32 paymentTransactionHash,bytes32 paymentAuthorizationNonce,uint64 issuedAt,uint64 expiresAt)`
3. Compare it with the signer of free responses from your own configuration. Never the envelope's own.
4. Refuse an envelope with one payment field null and the other set, an all-zero hash, or a time finer than a second. Each would share a signature with a different envelope.
5. Check that `endpoint` and `request` are what you asked for, that it has not expired, and that you have not seen its `nonce`.

`verifyCanonicalEnvelope` in `@canon/core/verify` does steps 1 to 4, and `ReplayGuard` tracks nonces. It never calls an envelope that names a payment valid. `checkAttestation` looks only at the signature of either kind.

`CanonRegistry.verifyAttestation` knows only the signing domain of `canon/2`, so **it cannot check a `canon/3` attestation**. `verifyReceipt` and the checkpoints work as before.

### A paid response

It counts only if four parties signed the same thing, and the chain shows the payment. All of that is in `release`, except the payment, which **you look up at a provider of your own**:

| Part of `release` | What it is |
| --- | --- |
| `bundle.proposal`, `bundle.apiSignature` | The API: this text shall be the outcome of this payment |
| `bundle.confirmation`, `bundle.checkerSignature` | The payment checker: I found this payment on the chain |
| `receipt`, `signatures` | The place in the journal of both [keepers](ARCHITECTURE.md#the-keepers), signed by each of them. Each one looked at the payment itself |
| `register` | The entry in the public register that has this outcome |

```ts
import { followLists, keeperClient, verifyPaidResponse } from "@canon/core/register";

// OPERATOR_LIST is {version, hash}, from CANON's documentation. The lists can come from anyone.
const rules = await followLists(OPERATOR_LIST, (await (await fetch(`${API}/v1/operators`)).json()).lists);
const check = await verifyPaidResponse(response, { rules, client: myOwnRpcClient, payer: myWallet, endpoint: "/v1/quote" });
if (check.status !== "valid") throw new Error(check.reason);
```

| `status` | Meaning |
| --- | --- |
| `valid` | All signatures are by keys that two operators approved. Your provider shows exactly this payment, by you, to a vault on the list, for a price on the list. The outcome is in the register, by its publisher, and no refund came first |
| `payment not verified` | The signatures are right, and the chain could not be asked or does not show everything yet. **Do not act on it.** Ask again |
| `invalid` | It does not count. `reason` says why |

Then check that `paymentAuthorizationNonce` is the nonce that **you** signed, and step 5 above. It never says that the data is true.

If you lost the response, repeat the request. If the API is gone, `recoverResponse` gets it from the keepers with your retrieval nonce. They keep it encrypted, and only that nonce opens it.

## What the signature proves

| Statement | Basis |
| --- | --- |
| The holder of the signer key signed exactly this content, for this endpoint, payment and time window | The signature. Somebody who stole the key can do that too |
| Nothing was changed, added or removed since | The signature and hash |
| `sourceType`, freshness and validation status follow from the listed sources | Recomputed by the verifier |
| The named transaction paid CANON, how much, and from whom | **Not proven by the signature.** `verifyPaidResponse` checks it with your own RPC |
| This is the one outcome of the payment, and no refund came first | `release`, with the public register |
| The response is in a committed checkpoint | Not in the envelope. Check the receipt with `CanonRegistry.verifyReceipt` |

A reorganization can move a payment to another transaction after signing. The one that the envelope names is then not on the chain, and `verifyEnvelopePayment` says so. `paymentAuthorizationNonce` still identifies the payment on the chain.

Once the payment is final, CANON signs a **correction**: the same attestation, with only `paymentTransactionHash` and `signature` changed. It is in the receipt as `payment.correction`, and the checkpoint holds the corrected leaf. Keep the original envelope and check the two together, without asking CANON:

```ts
import { verifyCorrection } from "@canon/core/verify";
const check = await verifyCorrection(envelope, correction, TRUSTED_SIGNER);
```

`verifyPaidResponse` finds a payment that moved by its nonce, and does not need the correction. `verifyCorrection` accepts one only if the envelope is genuine, the same signer signed both, and nothing else differs. That the new transaction paid is still for the chain to show. The nonce is the same in both, so a `ReplayGuard` sees one response and not two.

These remain CANON's assertions, which you either trust or check at the source:

- that the sources returned this data, at these times and with these latencies;
- that a source's own `observedAt` is right;
- that the listed checks ran;
- that the data is correct. A signature makes a wrong answer attributable, not right.

For `onchain` sources you can repeat the read at `blockNumber`. For `web` sources, `contentHash` lets you compare the document if you can still get it.

A free response says so with null payment fields, and that too is signed. If you paid and received null fields, you have signed evidence of the discrepancy.

## Compatibility

- **`canon/3` replaces `canon/2`.** The fields are the same. `schemaVersion`, the version of the signing domain and the keys are different, so neither can pass for the other. A client for `canon/3` refuses `canon/2`, and one for `canon/2` cannot read `canon/3`.
- **A `canon/2` response is a record, and no proof of payment.** All it had was one signature, so whoever steals the old key could make more of them, with any date. `verifyArchived` in `@canon/core/legacy` says `genuine record` only for responses on the list that two operators approved at [the changeover](DEPLOYMENT.md#the-changeover), and never that anyone paid. No old response was changed or signed again.
- **Clients from before the changeover sign no new payment.** The terms now say `CANON payment/2`, which they do not know, so they stop before signing. **But an old client that only verifies still believes an old key**, also after it was revoked, because it never asks. Only an update helps.
- **Do not rename or reshape a received envelope before verifying it.** Keep the original as the proof.
- **Changing any field** needs a new `schemaVersion`. **Changing `CanonAttestation` or a checkpoint leaf** also needs a new `CanonRegistry`.
- The checkpoint leaf of a receipt is `(payloadHash, nonce, signer, issuedAt, paymentTransaction)`, as before. `payloadHash` no longer covers the nonce, so two responses can share it. Identify a response by its signature, or by signer and nonce.

## Test vector

Signed with the public test key `0x1111…11` (32 bytes of `0x11`), with made-up payment hashes and data. `packages/core/test/envelope.test.ts` checks it, and `packages/contracts/test/CanonRegistry.t.sol` checks the same digest and signature in Solidity, along with those of its free twin.

```json
{
  "schemaVersion": "canon/3",
  "endpoint": "/v1/quote",
  "sourceType": "onchain",
  "request": {
    "symbol": "AAPL",
    "source": "auto"
  },
  "sources": [
    {
      "name": "Chainlink Data Feed",
      "type": "onchain",
      "role": "data",
      "locator": "https://robinhoodchain.blockscout.com/address/0x6B22A786bAa607d76728168703a39Ea9C99f2cD0",
      "fetchedAt": "2026-01-02T03:04:05.678Z",
      "observedAt": "2026-01-02T03:04:00.000Z",
      "maxAgeSeconds": 86400,
      "latencyMs": 12,
      "blockNumber": "7",
      "contentHash": null
    }
  ],
  "observedAt": "2026-01-02T03:04:00.000Z",
  "maxAgeSeconds": 86400,
  "isStale": false,
  "data": {
    "symbol": "AAPL",
    "currency": "USD",
    "price": {
      "decimal": "1.5",
      "units": "15",
      "decimals": 1
    },
    "basis": "per_token",
    "provider": "chainlink",
    "feed": "0x6B22A786bAa607d76728168703a39Ea9C99f2cD0",
    "feedDescription": "Robinhood AAPL / USD",
    "roundId": "1",
    "token": "0xaF3D76f1834A1d425780943C99Ea8A608f8a93f9",
    "uiMultiplier": null
  },
  "validation": {
    "status": "passed",
    "checks": [
      "data_schema",
      "price_positive"
    ],
    "warnings": []
  },
  "attestation": {
    "chainId": 4663,
    "signer": "0x19E7E376E7C213B7E7e7e46cc70A5dD086DAff2A",
    "payloadHash": "0x4e401685c29f8d363d00130a6f3a9e05798c03ed5eadddba5d78641813b8be6a",
    "nonce": "0xabababababababababababababababababababababababababababababababab",
    "paymentTransactionHash": "0xcdcdcdcdcdcdcdcdcdcdcdcdcdcdcdcdcdcdcdcdcdcdcdcdcdcdcdcdcdcdcdcd",
    "paymentAuthorizationNonce": "0xefefefefefefefefefefefefefefefefefefefefefefefefefefefefefefefef",
    "issuedAt": "2026-01-02T03:04:05Z",
    "expiresAt": "2026-01-02T03:09:05Z",
    "signature": "0xd69c562a61ffc5dfe14f8496f42b65c8237ed6939c25563059cdb90fac462c9f134a68ad96beeb0997998230cd63c6f0f69837ca51a20c6e649263cf11b916311b"
  }
}
```
