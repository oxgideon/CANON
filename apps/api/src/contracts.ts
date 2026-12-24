import { parseAbi } from "viem";

export const registryAbi = parseAbi([
  "struct Checkpoint { bytes32 root; uint64 leafCount; uint64 periodStart; uint64 periodEnd; uint64 committedAt; address committer; }",
  "function isSigner(address) view returns (bool)",
  "function checkpointCount() view returns (uint256)",
  "function checkpointIdOfRoot(bytes32) view returns (uint256)",
  "function getCheckpoint(uint256 id) view returns (Checkpoint)",
  "struct Receipt { bytes32 payloadHash; bytes32 nonce; address signer; uint64 issuedAt; bytes32 paymentTransaction; }",
  "function verifyReceipt(uint256 id, Receipt receipt, bytes32[] proof) view returns (bool)",
  "error NotSignerOrOwner(address caller)",
  "error EmptyCheckpoint()",
  "error InvalidPeriod(uint64 periodStart, uint64 periodEnd)",
  "error RootAlreadyCommitted(bytes32 root, uint256 id)",
  "function commitCheckpoint(bytes32 root, uint64 leafCount, uint64 periodStart, uint64 periodEnd) returns (uint256)",
  "event CheckpointCommitted(uint256 indexed id, bytes32 indexed root, address indexed committer, uint64 leafCount, uint64 periodStart, uint64 periodEnd)",
]);

export const stakingAbi = parseAbi([
  "function getTier(address user) view returns (uint8)",
  "function tierThresholds() view returns (uint256[3])",
  "function stakingToken() view returns (address)",
]);

export const vaultAbi = parseAbi([
  "function feeToken() view returns (address)",
  "function totalFeesCollected() view returns (uint256)",
  "function totalRouted() view returns (uint256)",
  "function pendingFees() view returns (uint256)",
]);

export const usdgAbi = parseAbi([
  "event Transfer(address indexed from, address indexed to, uint256 value)",
  "event AuthorizationUsed(address indexed authorizer, bytes32 indexed nonce)",
  "event AuthorizationCanceled(address indexed authorizer, bytes32 indexed nonce)",
  "function DOMAIN_SEPARATOR() view returns (bytes32)",
  "function balanceOf(address account) view returns (uint256)",
  "function authorizationState(address authorizer, bytes32 nonce) view returns (bool)",
  "function transferWithAuthorization(address from, address to, uint256 value, uint256 validAfter, uint256 validBefore, bytes32 nonce, bytes signature)",
]);

/** The parts of a Safe that show how many people have to sign. */
export const multisigAbi = parseAbi(["function getThreshold() view returns (uint256)", "function getOwners() view returns (address[])"]);
