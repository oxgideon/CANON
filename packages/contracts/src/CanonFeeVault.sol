// SPDX-License-Identifier: MIT
pragma solidity ^0.8.24;

import {Ownable, Ownable2Step} from "@openzeppelin/contracts/access/Ownable2Step.sol";
import {IERC20} from "@openzeppelin/contracts/token/ERC20/IERC20.sol";
import {SafeERC20} from "@openzeppelin/contracts/token/ERC20/utils/SafeERC20.sol";
import {ReentrancyGuard} from "@openzeppelin/contracts/utils/ReentrancyGuard.sol";

/// @title CanonFeeVault
/// @notice Receives USDG fees and routes them to a fixed-share set of recipients.
/// @dev x402 settlements are plain token transfers to this address, so routing works from the balance.
///      `payFee` is for contracts and wallets that pay by allowance and want an attributable event.
contract CanonFeeVault is Ownable2Step, ReentrancyGuard {
    using SafeERC20 for IERC20;

    struct Route {
        address recipient;
        uint16 bps;
    }

    uint256 public constant BPS = 10_000;
    uint256 public constant MAX_ROUTES = 10;

    IERC20 public immutable feeToken;
    /// @notice Fees already sent to recipients.
    uint256 public totalRouted;
    Route[] private _routes;

    event FeePaid(address indexed payer, bytes32 indexed reference_, uint256 amount);
    event FeesRouted(address indexed caller, uint256 amount);
    event RoutePaid(address indexed recipient, uint256 amount);
    event RoutesUpdated(Route[] routes);
    event TokenRescued(address indexed token, address indexed to, uint256 amount);

    error ZeroAddress();
    error ZeroAmount();
    error InvalidRouteCount(uint256 count);
    error InvalidRoute(address recipient, uint16 bps);
    error SharesMustTotal10000(uint256 total);
    error CannotRescueFeeToken();

    constructor(address owner_, IERC20 feeToken_, Route[] memory routes_) Ownable(owner_) {
        if (address(feeToken_) == address(0)) revert ZeroAddress();
        feeToken = feeToken_;
        _setRoutes(routes_);
    }

    function payFee(uint256 amount, bytes32 reference_) external nonReentrant {
        if (amount == 0) revert ZeroAmount();
        feeToken.safeTransferFrom(msg.sender, address(this), amount);
        emit FeePaid(msg.sender, reference_, amount);
    }

    /// @notice Sends the full balance to the configured recipients. Anyone may call it.
    function routeFees() external nonReentrant returns (uint256 amount) {
        amount = _routeFees();
        if (amount == 0) revert ZeroAmount();
    }

    /// @notice Replaces the recipients. Fees already collected are first paid out on the old shares.
    function setRoutes(Route[] calldata routes_) external onlyOwner nonReentrant {
        _routeFees();
        _setRoutes(routes_);
    }

    /// @notice Escape hatch if a recipient cannot receive the fee token (for example, it is frozen by the issuer),
    ///         which would otherwise make every payout, and so `setRoutes`, revert.
    function forceSetRoutes(Route[] calldata routes_) external onlyOwner {
        _setRoutes(routes_);
    }

    /// @notice Recovers tokens sent here by mistake. Fees themselves can only leave through the routes.
    function rescueToken(IERC20 token, address to) external onlyOwner nonReentrant {
        if (token == feeToken) revert CannotRescueFeeToken();
        if (to == address(0)) revert ZeroAddress();
        uint256 amount = token.balanceOf(address(this));
        if (amount == 0) revert ZeroAmount();
        token.safeTransfer(to, amount);
        emit TokenRescued(address(token), to, amount);
    }

    /// @notice All fees ever received, routed or not. x402 settlements count as soon as the transfer lands.
    /// @dev Fee tokens can only leave through `_routeFees`, so received = routed + balance. A plain token transfer
    ///      cannot be told apart from an x402 settlement here, so anything sent to this address counts as a fee.
    function totalFeesCollected() external view returns (uint256) {
        return totalRouted + feeToken.balanceOf(address(this));
    }

    /// @notice Fees received but not yet routed.
    function pendingFees() external view returns (uint256) {
        return feeToken.balanceOf(address(this));
    }

    function getRoutes() external view returns (Route[] memory) {
        return _routes;
    }

    function _routeFees() private returns (uint256 amount) {
        amount = feeToken.balanceOf(address(this));
        if (amount == 0) return 0;
        totalRouted += amount;
        uint256 remaining = amount;
        uint256 last = _routes.length - 1;
        for (uint256 i; i <= last; ++i) {
            Route memory route = _routes[i];
            // The last recipient takes the rounding remainder, so nothing is stranded.
            uint256 share = i == last ? remaining : (amount * route.bps) / BPS;
            remaining -= share;
            if (share != 0) {
                feeToken.safeTransfer(route.recipient, share);
                emit RoutePaid(route.recipient, share);
            }
        }
        emit FeesRouted(msg.sender, amount);
    }

    function _setRoutes(Route[] memory routes_) private {
        if (routes_.length == 0 || routes_.length > MAX_ROUTES) revert InvalidRouteCount(routes_.length);
        delete _routes;
        uint256 total;
        for (uint256 i; i < routes_.length; ++i) {
            Route memory route = routes_[i];
            if (route.recipient == address(0) || route.recipient == address(this) || route.bps == 0) {
                revert InvalidRoute(route.recipient, route.bps);
            }
            total += route.bps;
            _routes.push(route);
        }
        if (total != BPS) revert SharesMustTotal10000(total);
        emit RoutesUpdated(routes_);
    }
}
