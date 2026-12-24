// SPDX-License-Identifier: MIT
pragma solidity ^0.8.24;

interface Vm {
    function prank(address) external;
    function startPrank(address) external;
    function stopPrank() external;
    function warp(uint256) external;
    function assume(bool) external;
    function expectRevert(bytes4) external;
    function expectRevert(bytes calldata) external;
    function expectEmit(bool, bool, bool, bool, address) external;
    function addr(uint256) external pure returns (address);
    function sign(uint256, bytes32) external pure returns (uint8, bytes32, bytes32);
    function setEnv(string calldata, string calldata) external;
    function toString(address) external pure returns (string memory);
    function chainId(uint256) external;
}

/// @dev The small slice of forge-std used here. forge-std is not published to npm by its authors,
///      and declaring these cheatcodes keeps the package installable from the registry alone.
abstract contract TestBase {
    Vm internal constant vm = Vm(address(uint160(uint256(keccak256("hevm cheat code")))));

    error AssertionFailed(string what);

    function assertTrue(bool ok) internal pure {
        if (!ok) revert AssertionFailed("expected true");
    }

    function assertFalse(bool ok) internal pure {
        if (ok) revert AssertionFailed("expected false");
    }

    function assertEq(uint256 a, uint256 b) internal pure {
        if (a != b) revert AssertionFailed("uint256 mismatch");
    }

    function assertEq(address a, address b) internal pure {
        if (a != b) revert AssertionFailed("address mismatch");
    }

    function assertEq(bytes32 a, bytes32 b) internal pure {
        if (a != b) revert AssertionFailed("bytes32 mismatch");
    }
}
