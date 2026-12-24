// SPDX-License-Identifier: MIT
pragma solidity ^0.8.24;

import {TestBase} from "./TestBase.sol";
import {CanonRegistry} from "../src/CanonRegistry.sol";
import {Ownable} from "@openzeppelin/contracts/access/Ownable.sol";

contract CanonRegistryTest is TestBase {
    CanonRegistry registry;
    address owner = address(0xA11CE);
    address stranger = address(0xBAD);
    uint256 signerKey = 0x5167;
    address signer;

    function setUp() public {
        vm.warp(1_800_000_000);
        signer = vm.addr(signerKey);
        registry = new CanonRegistry(owner, signer);
    }

    function _pair(bytes32 a, bytes32 b) internal pure returns (bytes32) {
        return a < b ? keccak256(abi.encodePacked(a, b)) : keccak256(abi.encodePacked(b, a));
    }

    function _commit(bytes32 root, uint64 leaves) internal returns (uint256) {
        vm.prank(signer);
        return registry.commitCheckpoint(root, leaves, 1_700_000_000, 1_700_000_100);
    }

    function test_constructorRejectsZeroAddresses() public {
        vm.expectRevert(CanonRegistry.ZeroAddress.selector);
        new CanonRegistry(owner, address(0));
        vm.expectRevert(abi.encodeWithSelector(Ownable.OwnableInvalidOwner.selector, address(0)));
        new CanonRegistry(address(0), signer);
    }

    function test_onlyOwnerManagesSigners() public {
        bytes memory denied = abi.encodeWithSelector(Ownable.OwnableUnauthorizedAccount.selector, stranger);
        vm.startPrank(stranger);
        vm.expectRevert(denied);
        registry.setSigner(stranger, true);
        vm.stopPrank();

        vm.startPrank(owner);
        registry.setSigner(stranger, true);
        assertTrue(registry.isSigner(stranger));
        registry.setSigner(signer, false);
        vm.expectRevert(CanonRegistry.ZeroAddress.selector);
        registry.setSigner(address(0), true);
        vm.stopPrank();
        assertFalse(registry.isSigner(signer));
    }

    function test_ownershipTransferIsTwoStep() public {
        vm.prank(owner);
        registry.transferOwnership(stranger);
        assertEq(registry.owner(), owner);
        vm.prank(stranger);
        registry.acceptOwnership();
        assertEq(registry.owner(), stranger);
    }

    function test_signerOrOwnerMayCommit() public {
        vm.prank(signer);
        assertEq(registry.commitCheckpoint(bytes32(uint256(1)), 1, 1, 2), 1);
        vm.prank(owner);
        assertEq(registry.commitCheckpoint(bytes32(uint256(2)), 1, 1, 2), 2);
        assertEq(registry.getCheckpoint(2).committer, owner);

        vm.expectRevert(abi.encodeWithSelector(CanonRegistry.NotSignerOrOwner.selector, stranger));
        vm.prank(stranger);
        registry.commitCheckpoint(bytes32(uint256(3)), 1, 1, 2);

        vm.prank(owner);
        registry.setSigner(signer, false);
        vm.expectRevert(abi.encodeWithSelector(CanonRegistry.NotSignerOrOwner.selector, signer));
        vm.prank(signer);
        registry.commitCheckpoint(bytes32(uint256(3)), 1, 1, 2);
    }

    function test_commitStoresCheckpoint() public {
        uint256 id = _commit(bytes32(uint256(7)), 3);
        assertEq(id, 1);
        assertEq(registry.checkpointCount(), 1);
        CanonRegistry.Checkpoint memory c = registry.getCheckpoint(1);
        assertEq(c.root, bytes32(uint256(7)));
        assertEq(c.leafCount, 3);
        assertEq(c.committedAt, block.timestamp);
        assertEq(c.committer, signer);
    }

    function test_commitRejectsInvalidInput() public {
        vm.startPrank(signer);
        vm.expectRevert(CanonRegistry.EmptyCheckpoint.selector);
        registry.commitCheckpoint(bytes32(0), 1, 1, 2);
        vm.expectRevert(CanonRegistry.EmptyCheckpoint.selector);
        registry.commitCheckpoint(bytes32(uint256(1)), 0, 1, 2);
        vm.expectRevert(abi.encodeWithSelector(CanonRegistry.InvalidPeriod.selector, 3, 2));
        registry.commitCheckpoint(bytes32(uint256(1)), 1, 3, 2);
        uint64 future = uint64(block.timestamp) + 1;
        vm.expectRevert(abi.encodeWithSelector(CanonRegistry.InvalidPeriod.selector, 1, future));
        registry.commitCheckpoint(bytes32(uint256(1)), 1, 1, future);
        registry.commitCheckpoint(bytes32(uint256(1)), 1, 1, future - 1);
        vm.expectRevert(abi.encodeWithSelector(CanonRegistry.RootAlreadyCommitted.selector, bytes32(uint256(1)), 1));
        registry.commitCheckpoint(bytes32(uint256(1)), 1, 1, 2);
        vm.stopPrank();
    }

    function test_unknownCheckpointReverts() public {
        vm.expectRevert(abi.encodeWithSelector(CanonRegistry.UnknownCheckpoint.selector, 0));
        registry.getCheckpoint(0);
        vm.expectRevert(abi.encodeWithSelector(CanonRegistry.UnknownCheckpoint.selector, 1));
        registry.verifyInclusion(1, bytes32(0), new bytes32[](0));
    }

    function test_inclusionProofs() public {
        bytes32[3] memory leaves;
        for (uint256 i; i < 3; ++i) {
            leaves[i] = registry.receiptLeaf(bytes32(i + 1), bytes32(i), signer, uint64(i), bytes32(0));
        }
        bytes32 left = _pair(leaves[0], leaves[1]);
        uint256 id = _commit(_pair(left, leaves[2]), 3);

        bytes32[] memory proof = new bytes32[](2);
        (proof[0], proof[1]) = (leaves[1], leaves[2]);
        assertTrue(registry.verifyInclusion(id, leaves[0], proof));
        assertFalse(registry.verifyInclusion(id, leaves[1], proof));

        proof = new bytes32[](1);
        proof[0] = left;
        assertTrue(registry.verifyInclusion(id, leaves[2], proof));
        bytes32 altered = registry.receiptLeaf(bytes32(uint256(3)), bytes32(uint256(2)), signer, 2, bytes32(uint256(1)));
        assertFalse(registry.verifyInclusion(id, altered, proof));
    }

    function test_verifyReceipt() public {
        CanonRegistry.Receipt memory receipt =
            CanonRegistry.Receipt(keccak256("payload"), bytes32(uint256(5)), signer, 1_700_000_050, keccak256("payment"));
        bytes32 leaf = registry.receiptLeaf(
            receipt.payloadHash, receipt.nonce, receipt.signer, receipt.issuedAt, receipt.paymentTransaction
        );
        bytes32 sibling = keccak256("sibling");
        uint256 id = _commit(_pair(leaf, sibling), 2);
        bytes32[] memory proof = new bytes32[](1);
        proof[0] = sibling;
        assertTrue(registry.verifyReceipt(id, receipt, proof));
        assertTrue(registry.verifyInclusion(id, leaf, proof));

        // Rotating the signer must not invalidate history.
        vm.prank(owner);
        registry.setSigner(signer, false);
        assertTrue(registry.verifyReceipt(id, receipt, proof));

        assertFalse(registry.verifyReceipt(id, receipt, new bytes32[](0)));
        receipt.paymentTransaction = bytes32(0);
        assertFalse(registry.verifyReceipt(id, receipt, proof));
        receipt.paymentTransaction = keccak256("payment");
        receipt.signer = stranger;
        assertFalse(registry.verifyReceipt(id, receipt, proof));
        receipt.signer = signer;
        receipt.issuedAt += 1;
        assertFalse(registry.verifyReceipt(id, receipt, proof));
        receipt.issuedAt -= 1;
        receipt.nonce = 0;
        assertFalse(registry.verifyReceipt(id, receipt, proof));
        receipt.nonce = bytes32(uint256(5));
        receipt.payloadHash = keccak256("other");
        assertFalse(registry.verifyReceipt(id, receipt, proof));
        vm.expectRevert(abi.encodeWithSelector(CanonRegistry.UnknownCheckpoint.selector, 2));
        registry.verifyReceipt(2, receipt, proof);
    }

    function testFuzz_twoLeafProof(bytes32 a, bytes32 b, bytes32 other) public {
        bytes32 leafA = registry.receiptLeaf(a, a, signer, 1, b);
        bytes32 leafB = registry.receiptLeaf(b, b, signer, 2, a);
        vm.assume(other != leafA && other != leafB);
        uint256 id = _commit(_pair(leafA, leafB), 2);
        bytes32[] memory proof = new bytes32[](1);
        proof[0] = leafB;
        assertTrue(registry.verifyInclusion(id, leafA, proof));
        assertFalse(registry.verifyInclusion(id, other, proof));
    }

    function _signed(uint256 key, CanonRegistry.CanonicalPayload memory p) internal view returns (bytes memory) {
        bytes32 domain = keccak256(
            abi.encode(
                keccak256("EIP712Domain(string name,string version,uint256 chainId)"),
                keccak256("CANON"),
                keccak256("1"),
                block.chainid
            )
        );
        bytes32 structHash = keccak256(
            abi.encode(
                registry.PAYLOAD_TYPEHASH(), p.payloadHash, p.nonce, keccak256(bytes(p.kind)), p.issuedAt, p.expiresAt
            )
        );
        (uint8 v, bytes32 r, bytes32 s) = vm.sign(key, keccak256(abi.encodePacked(hex"1901", domain, structHash)));
        return abi.encodePacked(r, s, v);
    }

    function test_verifyPayload() public {
        CanonRegistry.CanonicalPayload memory p = CanonRegistry.CanonicalPayload(
            keccak256("data"), bytes32(uint256(9)), "stock.quote", uint64(block.timestamp), uint64(block.timestamp + 60)
        );
        bytes memory sig = _signed(signerKey, p);
        assertTrue(registry.verifyPayload(p, sig));
        assertFalse(registry.verifyPayload(p, _signed(0xDEAD, p)));
        assertFalse(registry.verifyPayload(p, hex"1234"));

        p.payloadHash = keccak256("tampered");
        assertFalse(registry.verifyPayload(p, sig));
        p.payloadHash = keccak256("data");

        vm.warp(block.timestamp + 60);
        assertTrue(registry.verifyPayload(p, sig));
        vm.warp(block.timestamp + 1);
        assertFalse(registry.verifyPayload(p, sig));
    }

    function test_revokedSignerAndOtherChainAreRejected() public {
        CanonRegistry.CanonicalPayload memory p = CanonRegistry.CanonicalPayload(
            keccak256("data"), 0, "normalize", uint64(block.timestamp), uint64(block.timestamp + 60)
        );
        bytes memory sig = _signed(signerKey, p);
        uint256 original = block.chainid;
        vm.chainId(original + 1);
        assertFalse(registry.verifyPayload(p, sig));
        vm.chainId(original);
        assertTrue(registry.verifyPayload(p, sig));
        vm.prank(owner);
        registry.setSigner(signer, false);
        assertFalse(registry.verifyPayload(p, sig));
    }

    /// @dev Vector shared with packages/core/test/base.test.ts, so the two implementations cannot drift.
    function test_leafMatchesOffchainVector() public view {
        assertEq(
            registry.receiptLeaf(
                bytes32(uint256(0x11)),
                bytes32(uint256(0x22)),
                0x000000000000000000000000000000000000bEEF,
                1_700_000_000,
                bytes32(uint256(0x33))
            ),
            0xc01dad8db3a4f818c59719d2d90749a654ab3737f7ed138507714d34e3ff292c
        );
    }
}
