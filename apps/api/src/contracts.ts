import { parseAbi } from "viem";

export const registryAbi = parseAbi([
  "struct Checkpoint { bytes32 root; uint64 leafCount; uint64 periodStart; uint64 periodEnd; uint64 committedAt; address committer; }",
  "function isSigner(address) view returns (bool)",
  "function checkpointCount() view returns (uint256)",
  "function checkpointIdOfRoot(bytes32) view returns (uint256)",
  "function getCheckpoint(uint256 id) view returns (Checkpoint)",
  "function verifyInclusion(uint256 id, bytes32 leaf, bytes32[] proof) view returns (bool)",
  "error NotCommitter(address caller)",
  "error EmptyCheckpoint()",
  "error InvalidPeriod(uint64 periodStart, uint64 periodEnd)",
  "error RootAlreadyCommitted(bytes32 root, uint256 id)",
  "function commitCheckpoint(bytes32 root, uint64 leafCount, uint64 periodStart, uint64 periodEnd) returns (uint256)",
  "event CheckpointCommitted(uint256 indexed id, bytes32 indexed root, address indexed committer, uint64 leafCount, uint64 periodStart, uint64 periodEnd)",
]);

export const stakingAbi = parseAbi([
  "function tierOf(address account) view returns (uint8)",
  "function tierThresholds() view returns (uint256[3])",
  "function stakingToken() view returns (address)",
]);

export const usdgAbi = parseAbi([
  "event Transfer(address indexed from, address indexed to, uint256 value)",
  "event AuthorizationUsed(address indexed authorizer, bytes32 indexed nonce)",
  "function DOMAIN_SEPARATOR() view returns (bytes32)",
  "function authorizationState(address authorizer, bytes32 nonce) view returns (bool)",
]);
