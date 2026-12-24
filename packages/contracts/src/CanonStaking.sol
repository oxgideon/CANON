// SPDX-License-Identifier: MIT
pragma solidity ^0.8.24;

import {Ownable, Ownable2Step} from "@openzeppelin/contracts/access/Ownable2Step.sol";
import {IERC20} from "@openzeppelin/contracts/token/ERC20/IERC20.sol";
import {SafeERC20} from "@openzeppelin/contracts/token/ERC20/utils/SafeERC20.sol";
import {ReentrancyGuard} from "@openzeppelin/contracts/utils/ReentrancyGuard.sol";

/// @title CanonStaking
/// @notice Stake to reach an API access tier (0-3). Pays no yield, and the owner cannot move or lock stakes.
/// @dev Tier follows active stake only: it drops as soon as unstaking is requested, and the cooldown stops
///      one balance from being cycled through many wallets.
contract CanonStaking is Ownable2Step, ReentrancyGuard {
    using SafeERC20 for IERC20;

    struct Unstake {
        uint256 amount;
        uint64 availableAt;
    }

    uint64 public constant MAX_COOLDOWN = 30 days;
    IERC20 public immutable stakingToken;
    uint64 public cooldown;
    uint256 public totalStaked;
    uint256 public totalPending;
    uint256[3] private _thresholds;

    mapping(address account => uint256) public stakedOf;
    mapping(address account => Unstake) public pendingUnstake;

    event Staked(address indexed account, uint256 amount, uint256 activeStake);
    event UnstakeRequested(address indexed account, uint256 amount, uint64 availableAt);
    event Withdrawn(address indexed account, uint256 amount);
    event ThresholdsUpdated(uint256[3] thresholds);
    event CooldownUpdated(uint64 cooldown);

    error ZeroAddress();
    error ZeroAmount();
    error InsufficientStake(uint256 requested, uint256 available);
    error NothingPending();
    error CooldownActive(uint64 availableAt);
    error CooldownTooLong(uint64 cooldown);
    error ThresholdsNotIncreasing();

    constructor(address owner_, IERC20 stakingToken_, uint256[3] memory thresholds_, uint64 cooldown_)
        Ownable(owner_)
    {
        if (address(stakingToken_) == address(0)) revert ZeroAddress();
        stakingToken = stakingToken_;
        _setThresholds(thresholds_);
        _setCooldown(cooldown_);
    }

    function stake(uint256 amount) external nonReentrant {
        if (amount == 0) revert ZeroAmount();
        // Credit what actually arrived, so a fee-on-transfer token cannot make the pool insolvent.
        uint256 balanceBefore = stakingToken.balanceOf(address(this));
        stakingToken.safeTransferFrom(msg.sender, address(this), amount);
        uint256 received = stakingToken.balanceOf(address(this)) - balanceBefore;
        if (received == 0) revert ZeroAmount();
        stakedOf[msg.sender] += received;
        totalStaked += received;
        emit Staked(msg.sender, received, stakedOf[msg.sender]);
    }

    /// @notice Starts the cooldown. A further request adds to the pending amount and restarts the cooldown for all of it.
    function requestUnstake(uint256 amount) external {
        if (amount == 0) revert ZeroAmount();
        uint256 active = stakedOf[msg.sender];
        if (amount > active) revert InsufficientStake(amount, active);
        stakedOf[msg.sender] = active - amount;
        totalStaked -= amount;
        totalPending += amount;
        Unstake storage pending = pendingUnstake[msg.sender];
        pending.amount += amount;
        pending.availableAt = uint64(block.timestamp) + cooldown;
        emit UnstakeRequested(msg.sender, amount, pending.availableAt);
    }

    function withdraw() external nonReentrant returns (uint256 amount) {
        Unstake memory pending = pendingUnstake[msg.sender];
        amount = pending.amount;
        if (amount == 0) revert NothingPending();
        if (block.timestamp < pending.availableAt) revert CooldownActive(pending.availableAt);
        delete pendingUnstake[msg.sender];
        totalPending -= amount;
        stakingToken.safeTransfer(msg.sender, amount);
        emit Withdrawn(msg.sender, amount);
    }

    function tierOf(address account) external view returns (uint8) {
        return tierForAmount(stakedOf[account]);
    }

    function tierForAmount(uint256 amount) public view returns (uint8 tier) {
        while (tier < 3 && amount >= _thresholds[tier]) ++tier;
    }

    function tierThresholds() external view returns (uint256[3] memory) {
        return _thresholds;
    }

    function setTierThresholds(uint256[3] calldata thresholds_) external onlyOwner {
        _setThresholds(thresholds_);
    }

    /// @notice Applies to future unstake requests only.
    function setCooldown(uint64 cooldown_) external onlyOwner {
        _setCooldown(cooldown_);
    }

    function _setThresholds(uint256[3] memory t) private {
        if (t[0] == 0 || t[1] <= t[0] || t[2] <= t[1]) revert ThresholdsNotIncreasing();
        _thresholds = t;
        emit ThresholdsUpdated(t);
    }

    function _setCooldown(uint64 cooldown_) private {
        if (cooldown_ > MAX_COOLDOWN) revert CooldownTooLong(cooldown_);
        cooldown = cooldown_;
        emit CooldownUpdated(cooldown_);
    }
}
