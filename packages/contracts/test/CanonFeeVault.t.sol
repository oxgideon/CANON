// SPDX-License-Identifier: MIT
pragma solidity ^0.8.24;

import {TestBase} from "./TestBase.sol";
import {MockUSDG} from "./MockUSDG.sol";
import {CanonFeeVault} from "../src/CanonFeeVault.sol";
import {Ownable} from "@openzeppelin/contracts/access/Ownable.sol";
import {IERC20} from "@openzeppelin/contracts/token/ERC20/IERC20.sol";

contract FreezableUSDG is MockUSDG {
    mapping(address => bool) public frozen;

    function freeze(address account) external {
        frozen[account] = true;
    }

    function _update(address from, address to, uint256 value) internal override {
        require(!frozen[to], "frozen");
        super._update(from, to, value);
    }
}

contract CanonFeeVaultTest is TestBase {
    FreezableUSDG usdg;
    CanonFeeVault vault;
    address owner = address(0xA11CE);
    address treasury = address(0x7EA);
    address operations = address(0x095);
    address payer = address(0xFA4);

    event FeePaid(address indexed payer, bytes32 indexed reference_, uint256 amount);

    function setUp() public {
        usdg = new FreezableUSDG();
        vault = new CanonFeeVault(owner, IERC20(address(usdg)), _routes(8000, 2000));
        usdg.mint(payer, 1_000_000e6);
        vm.prank(payer);
        usdg.approve(address(vault), type(uint256).max);
    }

    function _routes(uint16 a, uint16 b) internal view returns (CanonFeeVault.Route[] memory r) {
        r = new CanonFeeVault.Route[](2);
        r[0] = CanonFeeVault.Route(treasury, a);
        r[1] = CanonFeeVault.Route(operations, b);
    }

    function test_payFeeCollectsAndEmits() public {
        vm.expectEmit(true, true, false, true, address(vault));
        emit FeePaid(payer, bytes32("ref"), 5e6);
        vm.prank(payer);
        vault.payFee(5e6, bytes32("ref"));
        assertEq(vault.pendingFees(), 5e6);
        vm.expectRevert(CanonFeeVault.ZeroAmount.selector);
        vm.prank(payer);
        vault.payFee(0, 0);
    }

    function test_routesDirectTransfers() public {
        vm.prank(payer);
        usdg.transfer(address(vault), 10e6); // how an x402 settlement arrives
        assertEq(vault.routeFees(), 10e6);
        assertEq(usdg.balanceOf(treasury), 8e6);
        assertEq(usdg.balanceOf(operations), 2e6);
        assertEq(vault.totalRouted(), 10e6);
        vm.expectRevert(CanonFeeVault.ZeroAmount.selector);
        vault.routeFees();
    }

    function test_totalFeesCollectedCountsRoutedAndUnrouted() public {
        assertEq(vault.totalFeesCollected(), 0);
        vm.prank(payer);
        usdg.transfer(address(vault), 10e6); // an x402 settlement
        assertEq(vault.totalFeesCollected(), 10e6);
        assertEq(vault.totalRouted(), 0);
        vm.prank(payer);
        vault.payFee(5e6, bytes32("ref"));
        assertEq(vault.totalFeesCollected(), 15e6);
        vault.routeFees();
        assertEq(vault.totalFeesCollected(), 15e6);
        assertEq(vault.totalRouted(), 15e6);
        assertEq(vault.pendingFees(), 0);
        vm.prank(payer);
        usdg.transfer(address(vault), 1);
        assertEq(vault.totalFeesCollected(), 15e6 + 1);

        // Unrelated tokens never count.
        MockUSDG other = new MockUSDG();
        other.mint(address(vault), 99);
        vm.prank(owner);
        vault.rescueToken(IERC20(address(other)), owner);
        assertEq(vault.totalFeesCollected(), 15e6 + 1);
    }

    function testFuzz_totalFeesCollectedNeverDrifts(uint64[4] calldata amounts, uint8 routeMask) public {
        uint256 expected;
        for (uint256 i; i < 4; ++i) {
            usdg.mint(address(vault), amounts[i]);
            expected += amounts[i];
            if (routeMask & (1 << i) != 0 && vault.pendingFees() != 0) vault.routeFees();
            assertEq(vault.totalFeesCollected(), expected);
            assertEq(vault.totalRouted() + vault.pendingFees(), expected);
        }
    }

    function testFuzz_routingConservesFunds(uint96 amount, uint16 bps) public {
        vm.assume(amount > 0 && bps > 0 && bps < 10_000);
        vm.prank(owner);
        vault.setRoutes(_routes(bps, 10_000 - bps));
        usdg.mint(address(vault), amount);
        vault.routeFees();
        assertEq(usdg.balanceOf(treasury), uint256(amount) * bps / 10_000);
        assertEq(usdg.balanceOf(treasury) + usdg.balanceOf(operations), amount);
        assertEq(vault.pendingFees(), 0);
    }

    function test_setRoutesPaysOldSharesFirst() public {
        usdg.mint(address(vault), 100);
        vm.prank(owner);
        vault.setRoutes(_routes(1, 9999));
        assertEq(usdg.balanceOf(treasury), 80);
        assertEq(vault.getRoutes()[0].bps, 1);
    }

    function test_forceSetRoutesRecoversFromFrozenRecipient() public {
        usdg.mint(address(vault), 100);
        usdg.freeze(treasury);
        CanonFeeVault.Route[] memory r = new CanonFeeVault.Route[](1);
        r[0] = CanonFeeVault.Route(operations, 10_000);
        vm.startPrank(owner);
        vm.expectRevert(abi.encodeWithSignature("Error(string)", "frozen"));
        vault.setRoutes(r);
        vault.forceSetRoutes(r);
        vm.stopPrank();
        vault.routeFees();
        assertEq(usdg.balanceOf(operations), 100);
    }

    function test_rejectsInvalidRoutes() public {
        vm.startPrank(owner);
        vm.expectRevert(abi.encodeWithSelector(CanonFeeVault.SharesMustTotal10000.selector, 9999));
        vault.setRoutes(_routes(8000, 1999));
        vm.expectRevert(abi.encodeWithSelector(CanonFeeVault.SharesMustTotal10000.selector, 10_001));
        vault.setRoutes(_routes(8000, 2001));
        vm.expectRevert(abi.encodeWithSelector(CanonFeeVault.InvalidRoute.selector, operations, 0));
        vault.setRoutes(_routes(10_000, 0));
        vm.expectRevert(abi.encodeWithSelector(CanonFeeVault.InvalidRouteCount.selector, 0));
        vault.setRoutes(new CanonFeeVault.Route[](0));
        vm.expectRevert(abi.encodeWithSelector(CanonFeeVault.InvalidRouteCount.selector, 11));
        vault.setRoutes(new CanonFeeVault.Route[](11));
        CanonFeeVault.Route[] memory r = _routes(5000, 5000);
        r[1].recipient = address(vault);
        vm.expectRevert(abi.encodeWithSelector(CanonFeeVault.InvalidRoute.selector, address(vault), 5000));
        vault.setRoutes(r);
        vm.stopPrank();
    }

    function test_accessControl() public {
        bytes memory denied = abi.encodeWithSelector(Ownable.OwnableUnauthorizedAccount.selector, payer);
        vm.startPrank(payer);
        vm.expectRevert(denied);
        vault.setRoutes(_routes(5000, 5000));
        vm.expectRevert(denied);
        vault.forceSetRoutes(_routes(5000, 5000));
        vm.expectRevert(denied);
        vault.rescueToken(IERC20(address(usdg)), payer);
        vm.stopPrank();
    }

    function test_rescueOnlyForeignTokens() public {
        MockUSDG other = new MockUSDG();
        other.mint(address(vault), 9);
        vm.startPrank(owner);
        vm.expectRevert(CanonFeeVault.CannotRescueFeeToken.selector);
        vault.rescueToken(IERC20(address(usdg)), owner);
        vm.expectRevert(CanonFeeVault.ZeroAddress.selector);
        vault.rescueToken(IERC20(address(other)), address(0));
        vault.rescueToken(IERC20(address(other)), owner);
        vm.stopPrank();
        assertEq(other.balanceOf(owner), 9);
    }

    function test_constructorRejectsZeroToken() public {
        vm.expectRevert(CanonFeeVault.ZeroAddress.selector);
        new CanonFeeVault(owner, IERC20(address(0)), _routes(5000, 5000));
    }
}
