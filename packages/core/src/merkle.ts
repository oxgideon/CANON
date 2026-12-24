import { type Hex, concat, encodeAbiParameters, keccak256 } from "viem";

export interface ReceiptLeaf {
  payloadHash: Hex;
  nonce: Hex;
  signer: Hex;
  issuedAt: bigint;
  /** Zero for calls that were not paid for. */
  paymentTransaction: Hex;
}

/** Same as CanonRegistry.receiptLeaf. */
export function receiptLeaf(receipt: ReceiptLeaf): Hex {
  const encoded = encodeAbiParameters(
    [{ type: "bytes32" }, { type: "bytes32" }, { type: "address" }, { type: "uint64" }, { type: "bytes32" }],
    [receipt.payloadHash, receipt.nonce, receipt.signer, receipt.issuedAt, receipt.paymentTransaction],
  );
  return keccak256(keccak256(encoded));
}

const hashPair = (a: Hex, b: Hex): Hex => keccak256(a < b ? concat([a, b]) : concat([b, a]));

/** The level above. A level can be done in parts of even length. */
export function nextLevel(level: Hex[]): Hex[] {
  const next: Hex[] = [];
  for (let i = 0; i < level.length; i += 2) {
    const [left, right] = [level[i] as Hex, level[i + 1]];
    next.push(right ? hashPair(left, right) : left);
  }
  return next;
}

export function merkleRoot(leaves: Hex[]): Hex {
  if (leaves.length === 0) throw new RangeError("a Merkle tree needs at least one leaf");
  let level = leaves;
  while (level.length > 1) level = nextLevel(level);
  return level[0] as Hex;
}

/** Every level of the tree, from the leaves to the root. */
export function merkleLevels(leaves: Hex[]): Hex[][] {
  const levels = [leaves];
  for (let level = leaves; level.length > 1; levels.push(level)) level = nextLevel(level);
  return levels;
}

export function proofFrom(levels: Hex[][], index: number): Hex[] {
  if (!Number.isInteger(index) || index < 0 || index >= (levels[0]?.length ?? 0)) throw new RangeError("leaf index out of range");
  return levels.slice(0, -1).flatMap((level, depth) => level[(index >> depth) ^ 1] ?? []);
}

export const merkleProof = (leaves: Hex[], index: number): Hex[] => proofFrom(merkleLevels(leaves), index);

export function verifyMerkleProof(leaf: Hex, proof: Hex[], root: Hex): boolean {
  return proof.reduce(hashPair, leaf) === root;
}
