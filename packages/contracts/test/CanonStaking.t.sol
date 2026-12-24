// SPDX-License-Identifier: MIT
pragma solidity ^0.8.24;

import {TestBase} from "./TestBase.sol";
import {MockUSDG} from "./MockUSDG.sol";
import {CanonStaking} from "../src/CanonStaking.sol";
import {Ownable} from "@openzeppelin/contracts/access/Ownable.sol";
import {IERC20} from "@openzeppelin/contracts/token/ERC20/IERC20.sol";

contract FeeOnTransferToken is MockUSDG {
    function _update(address from, address to, uint256 value) internal override {
        if (from != address(0) && to != address(0)) {
            super._update(from, address(0xFEE), value / 10);
            value -= value / 10;
        }
        super._update(from, to, value);
    }
}

contract CanonStakingTest is TestBase {
    MockUSDG token;
    CanonStaking staking;
    address owner = address(0xA11CE);
    address user = address(0xB0B);

    function setUp() public {
        token = new MockUSDG();
        staking = new CanonStaking(owner, IERC20(address(token)), [uint256(100), 1000, 10_000]);
        token.mint(user, 100_000);
        vm.prank(user);
        token.approve(address(staking), type(uint256).max);
    }

    function test_tierBoundaries() public view {
        assertEq(staking.tierForAmount(0), 0);
        assertEq(staking.tierForAmount(99), 0);
        assertEq(staking.tierForAmount(100), 1);
        assertEq(staking.tierForAmount(999), 1);
        assertEq(staking.tierForAmount(1000), 2);
        assertEq(staking.tierForAmount(9999), 2);
        assertEq(staking.tierForAmount(10_000), 3);
        assertEq(staking.tierForAmount(type(uint256).max), 3);
    }

    function test_unstakesInTheSameBlockWithoutFees() public {
        vm.startPrank(user);
        staking.stake(1500);
        assertEq(staking.getTier(user), 2);
        staking.unstake(1000);
        assertEq(staking.getTier(user), 1);
        assertEq(token.balanceOf(user), 99_500);
        staking.unstake(500);
        vm.stopPrank();
        assertEq(staking.getTier(user), 0);
        assertEq(token.balanceOf(user), 100_000);
        assertEq(staking.totalStaked(), 0);
        assertEq(token.balanceOf(address(staking)), 0);
    }

    function test_ownerCannotStopOrTakeAStake() public {
        vm.prank(user);
        staking.stake(1000);
        vm.startPrank(owner);
        staking.setTierThresholds([type(uint256).max - 2, type(uint256).max - 1, type(uint256).max]);
        vm.expectRevert(abi.encodeWithSelector(CanonStaking.InsufficientStake.selector, 1, 0));
        staking.unstake(1);
        staking.renounceOwnership();
        vm.stopPrank();
        assertEq(staking.getTier(user), 0);
        vm.prank(user);
        staking.unstake(1000);
        assertEq(token.balanceOf(user), 100_000);
    }

    function test_thresholdChangesApplyToExistingStakes() public {
        vm.prank(user);
        staking.stake(500);
        assertEq(staking.getTier(user), 1);
        vm.prank(owner);
        staking.setTierThresholds([uint256(100), 500, 600]);
        assertEq(staking.getTier(user), 2);
        assertEq(staking.tierThresholds()[2], 600);
    }

    function test_constructorValidates() public {
        vm.expectRevert(CanonStaking.ZeroAddress.selector);
        new CanonStaking(owner, IERC20(address(0)), [uint256(1), 2, 3]);
        vm.expectRevert(CanonStaking.ThresholdsNotIncreasing.selector);
        new CanonStaking(owner, IERC20(address(token)), [uint256(3), 2, 1]);
    }

    function test_invalidAmounts() public {
        vm.startPrank(user);
        vm.expectRevert(CanonStaking.ZeroAmount.selector);
        staking.stake(0);
        vm.expectRevert(CanonStaking.ZeroAmount.selector);
        staking.unstake(0);
        staking.stake(10);
        vm.expectRevert(abi.encodeWithSelector(CanonStaking.InsufficientStake.selector, 11, 10));
        staking.unstake(11);
        vm.stopPrank();
    }

    function test_ownerSettings() public {
        vm.startPrank(user);
        bytes memory denied = abi.encodeWithSelector(Ownable.OwnableUnauthorizedAccount.selector, user);
        vm.expectRevert(denied);
        staking.setTierThresholds([uint256(1), 2, 3]);
        vm.stopPrank();

        vm.startPrank(owner);
        staking.setTierThresholds([uint256(1), 2, 3]);
        assertEq(staking.tierForAmount(2), 2);
        vm.expectRevert(CanonStaking.ThresholdsNotIncreasing.selector);
        staking.setTierThresholds([uint256(0), 2, 3]);
        vm.expectRevert(CanonStaking.ThresholdsNotIncreasing.selector);
        staking.setTierThresholds([uint256(2), 2, 3]);
        vm.expectRevert(CanonStaking.ThresholdsNotIncreasing.selector);
        staking.setTierThresholds([uint256(1), 3, 3]);
        vm.stopPrank();
    }

    function test_creditsOnlyWhatArrives() public {
        FeeOnTransferToken taxed = new FeeOnTransferToken();
        CanonStaking pool = new CanonStaking(owner, IERC20(address(taxed)), [uint256(1), 2, 3]);
        taxed.mint(user, 100);
        vm.startPrank(user);
        taxed.approve(address(pool), 100);
        pool.stake(100);
        vm.stopPrank();
        assertEq(pool.stakedOf(user), 90);
        assertEq(taxed.balanceOf(address(pool)), 90);
    }

    function testFuzz_poolStaysSolvent(uint16 deposit, uint16 unstake) public {
        vm.assume(deposit > 0 && unstake > 0 && unstake <= deposit);
        vm.startPrank(user);
        staking.stake(deposit);
        staking.unstake(unstake);
        vm.stopPrank();
        assertEq(token.balanceOf(address(staking)), staking.totalStaked());
        assertEq(token.balanceOf(user), 100_000 - uint256(deposit) + unstake);
    }
}
