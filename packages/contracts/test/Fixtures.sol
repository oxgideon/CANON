// SPDX-License-Identifier: MIT
pragma solidity ^0.8.24;

import {ERC20} from "@openzeppelin/contracts/token/ERC20/ERC20.sol";

// Test-only stand-ins with the interfaces the API reads. Never deployed outside a local chain.

contract MockToken is ERC20 {
    uint8 private immutable _decimals;
    uint256 public uiMultiplier = 1.0005e18;
    bool public oraclePaused;

    constructor(string memory symbol_, uint8 decimals_) ERC20(symbol_, symbol_) {
        _decimals = decimals_;
    }

    function decimals() public view override returns (uint8) {
        return _decimals;
    }

    function setOraclePaused(bool paused) external {
        oraclePaused = paused;
    }

    function mint(address to, uint256 amount) external {
        _mint(to, amount);
    }
}

contract MockFeed {
    string public description;
    uint8 public constant decimals = 8;
    int256 public answer;
    uint256 public updatedAt;

    constructor(string memory description_, int256 answer_, uint256 updatedAt_) {
        (description, answer, updatedAt) = (description_, answer_, updatedAt_);
    }

    function latestRoundData() external view returns (uint80, int256, uint256, uint256, uint80) {
        return (7, answer, updatedAt, updatedAt, 7);
    }
}

contract MockV2Pair {
    uint112 private immutable _reserve0;
    uint112 private immutable _reserve1;

    constructor(uint112 reserve0, uint112 reserve1) {
        (_reserve0, _reserve1) = (reserve0, reserve1);
    }

    function getReserves() external view returns (uint112, uint112, uint32) {
        return (_reserve0, _reserve1, uint32(block.timestamp));
    }
}

contract MockV3Pool {
    uint160 private immutable _sqrtPriceX96;
    uint128 public immutable liquidity;

    constructor(uint160 sqrtPriceX96, uint128 liquidity_) {
        (_sqrtPriceX96, liquidity) = (sqrtPriceX96, liquidity_);
    }

    function slot0() external view returns (uint160, int24, uint16, uint16, uint16, uint8, bool) {
        return (_sqrtPriceX96, -100, 0, 1, 1, 0, true);
    }
}

/// @dev Acts as the v2 factory, the v3 factory and the v4 StateView.
contract MockVenues {
    mapping(bytes32 => address) private _pools;
    mapping(bytes32 => uint160) private _prices;

    function setPair(address a, address b, address pool) external {
        _pools[keccak256(abi.encode(a, b))] = pool;
        _pools[keccak256(abi.encode(b, a))] = pool;
    }

    function setPool(address a, address b, uint24 fee, address pool) external {
        _pools[keccak256(abi.encode(a, b, fee))] = pool;
        _pools[keccak256(abi.encode(b, a, fee))] = pool;
    }

    function setV4Price(bytes32 id, uint160 sqrtPriceX96) external {
        _prices[id] = sqrtPriceX96;
    }

    function getPair(address a, address b) external view returns (address) {
        return _pools[keccak256(abi.encode(a, b))];
    }

    function getPool(address a, address b, uint24 fee) external view returns (address) {
        return _pools[keccak256(abi.encode(a, b, fee))];
    }

    function getSlot0(bytes32 id) external view returns (uint160, int24, uint24, uint24) {
        return (_prices[id], 5, 0, 500);
    }

    function getLiquidity(bytes32 id) external view returns (uint128) {
        return _prices[id] == 0 ? 0 : 42;
    }
}
