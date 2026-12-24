// SPDX-License-Identifier: MIT
pragma solidity ^0.8.24;

import {Ownable, Ownable2Step} from "@openzeppelin/contracts/access/Ownable2Step.sol";
import {IERC20} from "@openzeppelin/contracts/token/ERC20/IERC20.sol";
import {SafeERC20} from "@openzeppelin/contracts/token/ERC20/utils/SafeERC20.sol";
import {ReentrancyGuard} from "@openzeppelin/contracts/utils/ReentrancyGuard.sol";

/// @title CanonStaking
/// @notice Stake to reach an API access tier (0-3). Unstake any amount at any time: there is no lock, cooldown,
///         penalty or fee, and it pays no yield.
/// @dev The owner can only change tier thresholds. No function lets anyone else move, freeze or delay a stake.
contract CanonStaking is Ownable2Step, ReentrancyGuard {
    using SafeERC20 for IERC20;

    IERC20 public immutable stakingToken;
    uint256 public totalStaked;
    uint256[3] private _thresholds;

    mapping(address account => uint256) public stakedOf;

    event Staked(address indexed account, uint256 amount, uint256 newStake);
    event Unstaked(address indexed account, uint256 amount, uint256 newStake);
    event ThresholdsUpdated(uint256[3] thresholds);

    error ZeroAddress();
    error ZeroAmount();
    error InsufficientStake(uint256 requested, uint256 available);
    error ThresholdsNotIncreasing();

    constructor(address owner_, IERC20 stakingToken_, uint256[3] memory thresholds_) Ownable(owner_) {
        if (address(stakingToken_) == address(0)) revert ZeroAddress();
        stakingToken = stakingToken_;
        _setThresholds(thresholds_);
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

    /// @notice Returns `amount` of the caller's stake in this transaction.
    function unstake(uint256 amount) external nonReentrant {
        if (amount == 0) revert ZeroAmount();
        uint256 staked = stakedOf[msg.sender];
        if (amount > staked) revert InsufficientStake(amount, staked);
        stakedOf[msg.sender] = staked - amount;
        totalStaked -= amount;
        stakingToken.safeTransfer(msg.sender, amount);
        emit Unstaked(msg.sender, amount, staked - amount);
    }

    /// @notice The access tier of `user`, from 0 (public) to 3.
    function getTier(address user) external view returns (uint8) {
        return tierForAmount(stakedOf[user]);
    }

    function tierForAmount(uint256 amount) public view returns (uint8 tier) {
        while (tier < 3 && amount >= _thresholds[tier]) ++tier;
    }

    function tierThresholds() external view returns (uint256[3] memory) {
        return _thresholds;
    }

    /// @notice Sets the minimum stake for tiers 1 to 3, in the token's smallest units. Applies to everyone at once.
    function setTierThresholds(uint256[3] calldata thresholds_) external onlyOwner {
        _setThresholds(thresholds_);
    }

    function _setThresholds(uint256[3] memory t) private {
        if (t[0] == 0 || t[1] <= t[0] || t[2] <= t[1]) revert ThresholdsNotIncreasing();
        _thresholds = t;
        emit ThresholdsUpdated(t);
    }
}
