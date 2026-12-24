// SPDX-License-Identifier: MIT
pragma solidity ^0.8.24;

import {Ownable, Ownable2Step} from "@openzeppelin/contracts/access/Ownable2Step.sol";
import {ECDSA} from "@openzeppelin/contracts/utils/cryptography/ECDSA.sol";
import {MerkleProof} from "@openzeppelin/contracts/utils/cryptography/MerkleProof.sol";

/// @title CanonRegistry
/// @notice Records which keys may sign CANON envelopes and anchors Merkle roots of issued receipts.
/// @dev An envelope signature proves who produced a payload. A checkpoint proof separately proves that
///      the receipt was committed onchain, at or before the checkpoint's block time.
contract CanonRegistry is Ownable2Step {
    struct Checkpoint {
        bytes32 root;
        uint64 leafCount;
        uint64 periodStart;
        uint64 periodEnd;
        uint64 committedAt;
        address committer;
    }

    /// @dev The fields of a CANON receipt that its Merkle leaf commits to.
    struct Receipt {
        bytes32 payloadHash;
        bytes32 nonce;
        address signer;
        uint64 issuedAt;
        bytes32 paymentTransaction;
    }

    /// @dev The EIP-712 type signed offchain by the oracle. A free response has zero in both payment fields.
    struct CanonAttestation {
        bytes32 payloadHash;
        string endpoint;
        bytes32 nonce;
        bytes32 paymentTransactionHash;
        bytes32 paymentAuthorizationNonce;
        uint64 issuedAt;
        uint64 expiresAt;
    }

    bytes32 public constant ATTESTATION_TYPEHASH = keccak256(
        "CanonAttestation(bytes32 payloadHash,string endpoint,bytes32 nonce,bytes32 paymentTransactionHash,bytes32 paymentAuthorizationNonce,uint64 issuedAt,uint64 expiresAt)"
    );

    mapping(address signer => bool) public isSigner;
    mapping(bytes32 root => uint256 checkpointId) public checkpointIdOfRoot;

    /// @notice Number of checkpoints. Ids start at 1; the latest checkpoint's id equals this value.
    uint256 public checkpointCount;
    mapping(uint256 id => Checkpoint) private _checkpoints;

    event SignerUpdated(address indexed signer, bool authorized);
    event CheckpointCommitted(
        uint256 indexed id,
        bytes32 indexed root,
        address indexed committer,
        uint64 leafCount,
        uint64 periodStart,
        uint64 periodEnd
    );

    error ZeroAddress();
    error NotSignerOrOwner(address caller);
    error EmptyCheckpoint();
    error InvalidPeriod(uint64 periodStart, uint64 periodEnd);
    error RootAlreadyCommitted(bytes32 root, uint256 id);
    error UnknownCheckpoint(uint256 id);

    constructor(address owner_, address signer_) Ownable(owner_) {
        _setSigner(signer_, true);
    }

    /// @notice Authorizes or revokes an oracle signer. Checkpoints it already committed stay valid.
    function setSigner(address signer, bool authorized) external onlyOwner {
        _setSigner(signer, authorized);
    }

    /// @notice Anchors a Merkle root of receipts. Callable by an authorized oracle signer or the owner.
    function commitCheckpoint(bytes32 root, uint64 leafCount, uint64 periodStart, uint64 periodEnd)
        external
        returns (uint256 id)
    {
        if (!isSigner[msg.sender] && msg.sender != owner()) revert NotSignerOrOwner(msg.sender);
        if (root == bytes32(0) || leafCount == 0) revert EmptyCheckpoint();
        if (periodStart > periodEnd || periodEnd > block.timestamp) revert InvalidPeriod(periodStart, periodEnd);
        if (checkpointIdOfRoot[root] != 0) revert RootAlreadyCommitted(root, checkpointIdOfRoot[root]);

        id = ++checkpointCount;
        checkpointIdOfRoot[root] = id;
        _checkpoints[id] = Checkpoint(root, leafCount, periodStart, periodEnd, uint64(block.timestamp), msg.sender);
        emit CheckpointCommitted(id, root, msg.sender, leafCount, periodStart, periodEnd);
    }

    function getCheckpoint(uint256 id) public view returns (Checkpoint memory) {
        if (id == 0 || id > checkpointCount) revert UnknownCheckpoint(id);
        return _checkpoints[id];
    }

    /// @notice Leaf for a receipt. Hashed twice so that an inner node can never pass as a leaf.
    function receiptLeaf(
        bytes32 payloadHash,
        bytes32 nonce,
        address signer,
        uint64 issuedAt,
        bytes32 paymentTransaction
    ) public pure returns (bytes32) {
        return keccak256(
            bytes.concat(keccak256(abi.encode(payloadHash, nonce, signer, issuedAt, paymentTransaction)))
        );
    }

    /// @notice True when exactly this receipt was committed in checkpoint `id`.
    /// @dev Proves inclusion only. It does not require the signer to still be authorized, so rotating a key does
    ///      not invalidate old receipts. Use `verifyAttestation` for the signature itself.
    function verifyReceipt(uint256 id, Receipt calldata receipt, bytes32[] calldata proof) external view returns (bool) {
        bytes32 leaf = receiptLeaf(
            receipt.payloadHash, receipt.nonce, receipt.signer, receipt.issuedAt, receipt.paymentTransaction
        );
        return MerkleProof.verifyCalldata(proof, getCheckpoint(id).root, leaf);
    }

    /// @notice As `verifyReceipt`, for a leaf computed with `receiptLeaf`.
    function verifyInclusion(uint256 id, bytes32 leaf, bytes32[] calldata proof) external view returns (bool) {
        return MerkleProof.verifyCalldata(proof, getCheckpoint(id).root, leaf);
    }

    /// @notice The EIP-712 digest that an oracle signs for `attestation`.
    function attestationDigest(CanonAttestation calldata attestation) public view returns (bytes32) {
        return _digest(
            keccak256(
                abi.encode(
                    ATTESTATION_TYPEHASH,
                    attestation.payloadHash,
                    keccak256(bytes(attestation.endpoint)),
                    attestation.nonce,
                    attestation.paymentTransactionHash,
                    attestation.paymentAuthorizationNonce,
                    attestation.issuedAt,
                    attestation.expiresAt
                )
            )
        );
    }

    /// @notice True when `signature` over `attestation` comes from a currently authorized signer and is unexpired.
    /// @dev Follows the offchain rules: the two payment fields are both set or both zero, and it expires after it is
    ///      issued. It cannot check the payload behind `payloadHash`, nor that the payment took place.
    function verifyAttestation(CanonAttestation calldata attestation, bytes calldata signature)
        external
        view
        returns (bool)
    {
        if (block.timestamp > attestation.expiresAt || attestation.expiresAt <= attestation.issuedAt) return false;
        if ((attestation.paymentTransactionHash == 0) != (attestation.paymentAuthorizationNonce == 0)) return false;
        (address recovered, ECDSA.RecoverError err,) = ECDSA.tryRecover(attestationDigest(attestation), signature);
        return err == ECDSA.RecoverError.NoError && isSigner[recovered];
    }

    /// @dev Matches the offchain domain {name, version, chainId}. verifyingContract is omitted so the oracle
    ///      can sign before a registry exists, and so a registry migration does not invalidate envelopes.
    function _digest(bytes32 structHash) private view returns (bytes32) {
        bytes32 separator = keccak256(
            abi.encode(
                keccak256("EIP712Domain(string name,string version,uint256 chainId)"),
                keccak256("CANON"),
                keccak256("2"),
                block.chainid
            )
        );
        return keccak256(abi.encodePacked(hex"1901", separator, structHash));
    }

    function _setSigner(address signer, bool authorized) private {
        if (signer == address(0)) revert ZeroAddress();
        isSigner[signer] = authorized;
        emit SignerUpdated(signer, authorized);
    }
}
