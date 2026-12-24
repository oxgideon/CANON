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
    uint64 constant COOLDOWN = 7 days;

    function setUp() public {
        vm.warp(1_800_000_000);
        token = new MockUSDG();
        staking = new CanonStaking(owner, IERC20(address(token)), [uint256(100), 1000, 10_000], COOLDOWN);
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

    function test_stakeUnstakeWithdraw() public {
        vm.startPrank(user);
        staking.stake(1500);
        assertEq(staking.tierOf(user), 2);
        staking.requestUnstake(1000);
        assertEq(staking.tierOf(user), 1);
        assertEq(staking.totalPending(), 1000);
        uint64 availableAt = uint64(block.timestamp) + COOLDOWN;
        vm.expectRevert(abi.encodeWithSelector(CanonStaking.CooldownActive.selector, availableAt));
        staking.withdraw();
        vm.warp(availableAt - 1);
        vm.expectRevert(abi.encodeWithSelector(CanonStaking.CooldownActive.selector, availableAt));
        staking.withdraw();
        vm.warp(availableAt);
        assertEq(staking.withdraw(), 1000);
        vm.expectRevert(CanonStaking.NothingPending.selector);
        staking.withdraw();
        vm.stopPrank();
        assertEq(token.balanceOf(user), 99_500);
        assertEq(staking.totalStaked(), 500);
        assertEq(staking.totalPending(), 0);
    }

    function test_secondRequestRestartsCooldown() public {
        vm.startPrank(user);
        staking.stake(300);
        staking.requestUnstake(100);
        vm.warp(block.timestamp + COOLDOWN - 1);
        staking.requestUnstake(50);
        (uint256 amount, uint64 availableAt) = staking.pendingUnstake(user);
        assertEq(amount, 150);
        assertEq(availableAt, block.timestamp + COOLDOWN);
        vm.stopPrank();
    }

    function test_invalidAmounts() public {
        vm.startPrank(user);
        vm.expectRevert(CanonStaking.ZeroAmount.selector);
        staking.stake(0);
        vm.expectRevert(CanonStaking.ZeroAmount.selector);
        staking.requestUnstake(0);
        staking.stake(10);
        vm.expectRevert(abi.encodeWithSelector(CanonStaking.InsufficientStake.selector, 11, 10));
        staking.requestUnstake(11);
        vm.stopPrank();
    }

    function test_ownerSettings() public {
        vm.startPrank(user);
        bytes memory denied = abi.encodeWithSelector(Ownable.OwnableUnauthorizedAccount.selector, user);
        vm.expectRevert(denied);
        staking.setTierThresholds([uint256(1), 2, 3]);
        vm.expectRevert(denied);
        staking.setCooldown(0);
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
        staking.setCooldown(30 days);
        vm.expectRevert(abi.encodeWithSelector(CanonStaking.CooldownTooLong.selector, uint64(30 days + 1)));
        staking.setCooldown(30 days + 1);
        vm.stopPrank();
    }

    function test_creditsOnlyWhatArrives() public {
        FeeOnTransferToken taxed = new FeeOnTransferToken();
        CanonStaking pool = new CanonStaking(owner, IERC20(address(taxed)), [uint256(1), 2, 3], 0);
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
        staking.requestUnstake(unstake);
        assertEq(token.balanceOf(address(staking)), staking.totalStaked() + staking.totalPending());
        vm.warp(block.timestamp + COOLDOWN);
        staking.withdraw();
        vm.stopPrank();
        assertEq(token.balanceOf(address(staking)), staking.totalStaked());
        assertEq(token.balanceOf(user), 100_000 - uint256(deposit) + unstake);
    }
}
