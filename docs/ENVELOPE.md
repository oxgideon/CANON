# Canonical envelope

Every data response is a `canon/1` envelope. This page gives its exact shape, the reasons for it, and how it relates to the project brief.

## Status against the brief

The implementation brief says to "implement the CanonicalEnvelope exactly as specified in the original brief". The original brief's field list was not included in the material this repository was built from, and it is not in the repository. **`canon/1` is therefore our own design, and it has not been compared field by field with the original.** Treat it as a deviation until that comparison is done.

We document this rather than guess at the original names, because a guess would look like conformance and would not be. The requirements that were available are all met:

| Requirement in the brief | Where it is |
| --- | --- |
| Deterministic JSON, RFC 8785 | Input to `payloadHash` |
| EIP-712/ECDSA signing | `signature`, `signer`, `chainId` |
| Exact decimal strings and scaled integers | Quantities in `data`: `{decimal, units, decimals}` |
| Source timestamps and latency | `sources[].fetchedAt`, `observedAt`, `latencyMs` |
| Stale-data detection | `freshness` |
| Payload hashing | `payloadHash` |
| Nonce handling | `nonce` |
| Signatures cannot authenticate modified data | Every field except `payloadHash` and `signature` is hashed, and unknown fields are rejected |
| Payload signatures distinct from payments and checkpoints | Neither is in the envelope. `POST /v1/verify` reports the three separately |

## Fields

All fields are required, and no others are allowed. The schema is `envelopeSchema` in `packages/core/src/envelope.ts`, and `/openapi.json` publishes it.

| Field | Type | Meaning |
| --- | --- | --- |
| `version` | `"canon/1"` | Format version |
| `kind` | string | `normalize`, `stock.quote`, `dex.liquidity`, `wallet.state` or `tx.decode` |
| `chainId` | integer | Also in the EIP-712 domain |
| `request` | object | The inputs that were used, with defaults filled in |
| `data` | object | The result. Its fields depend on `kind` |
| `sources` | array, at least one | `name`, `type`, `locator`, `fetchedAt`, `observedAt`, `latencyMs`, `blockNumber`, `contentHash` |
| `freshness` | object | `status` (`fresh`, `stale`, `unknown`), `observedAt`, `ageSeconds`, `maxAgeSeconds` |
| `issuedAt`, `expiresAt` | ISO 8601 UTC, milliseconds | When it was signed, and when to stop acting on it |
| `nonce` | 32-byte hex | Random, or the caller's `X-Canon-Nonce` |
| `signer` | address | Who claims to have signed. Compare it with a signer you already trust |
| `payloadHash` | 32-byte hex | keccak256 of the RFC 8785 form of every field above |
| `signature` | object | `scheme` (`eip712`) and `value` (65 bytes) |

The signed EIP-712 message is `CanonicalPayload(bytes32 payloadHash, bytes32 nonce, string kind, uint64 issuedAt, uint64 expiresAt)`, in the domain `{name: "CANON", version: "1", chainId}`.

## Design choices to check against the original

| Choice | Reason | If the original differs |
| --- | --- | --- |
| Metadata is top level, beside `data` | One rule covers everything: remove two fields, hash the rest | Nesting changes `payloadHash` only |
| `request` is signed | An answer cannot be passed off as the answer to another question | Removing it would weaken verification |
| `sources` is a list | A quote can depend on several reads, each with its own time and latency | A single source could not describe those responses |
| `signature` is an object with a scheme | A second scheme can be added without guessing from length | A plain string carries the same bytes |
| Payment and checkpoint are left out | Both happen after signing, so a signed envelope cannot contain them | Adding them would need unsigned fields, which are easy to mistake for signed ones |
| Unknown fields are rejected | Nothing unsigned can ride along | Extra fields need a new version |

## Compatibility

- **Do not rename or reshape a received envelope before verifying it.** Any change to a field name or value changes the hash. Convert only after `verifyCanonicalEnvelope` succeeds, and keep the original as the proof.
- **Changing envelope fields** needs a new `version`. The verifier refuses versions it does not know. The contracts are not affected: `CanonRegistry` sees only the hash and the `CanonicalPayload` fields.
- **Changing `CanonicalPayload` or a checkpoint leaf** also means changing `CanonRegistry` before it is deployed, or deploying a new one.
- Nothing is deployed yet, so aligning with the original now costs a schema change and new test vectors. After launch it would mean supporting two versions.

## Test vector

Signed with the public test key `0x1111…11` (32 bytes of `0x11`). Tests in `packages/core/test/base.test.ts` check this vector and the exact field list, so the format cannot change unnoticed.

```json
{
  "version": "canon/1",
  "kind": "stock.quote",
  "chainId": 4663,
  "request": {
    "symbol": "AAPL"
  },
  "data": {
    "price": {
      "decimal": "1.5",
      "units": "15",
      "decimals": 1
    }
  },
  "sources": [
    {
      "name": "t",
      "type": "chain",
      "locator": null,
      "fetchedAt": "2026-01-02T03:04:05.678Z",
      "observedAt": "2026-01-02T03:04:05.678Z",
      "latencyMs": 12,
      "blockNumber": "7",
      "contentHash": null
    }
  ],
  "freshness": {
    "status": "fresh",
    "observedAt": "2026-01-02T03:04:05.678Z",
    "ageSeconds": 0,
    "maxAgeSeconds": 60
  },
  "issuedAt": "2026-01-02T03:04:05.678Z",
  "expiresAt": "2026-01-02T03:05:05.678Z",
  "nonce": "0xabababababababababababababababababababababababababababababababab",
  "signer": "0x19E7E376E7C213B7E7e7e46cc70A5dD086DAff2A",
  "payloadHash": "0xa383d732b226060d7feb499c6de8cb24891380e7bc77786f693acd5a99d2385c",
  "signature": {
    "scheme": "eip712",
    "value": "0x156af59db381b06eea3f27827baeb46367ec4a81cba8ea52b2c98a171eb9bd29226265a79c8ba2a96b6becc1cb1576c8c7e783ffe481d60a1e82ea6f62ced7fc1c"
  }
}
```
