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

function nextLevel(level: Hex[]): Hex[] {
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

export function merkleProof(leaves: Hex[], index: number): Hex[] {
  if (!Number.isInteger(index) || index < 0 || index >= leaves.length) throw new RangeError("leaf index out of range");
  const proof: Hex[] = [];
  let level = leaves;
  for (let i = index; level.length > 1; i >>= 1) {
    const sibling = level[i ^ 1];
    if (sibling) proof.push(sibling);
    level = nextLevel(level);
  }
  return proof;
}

export function verifyMerkleProof(leaf: Hex, proof: Hex[], root: Hex): boolean {
  return proof.reduce(hashPair, leaf) === root;
}
