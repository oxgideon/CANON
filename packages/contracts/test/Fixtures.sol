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
    /// @dev Real pairs have this too. The API uses it to tell a pool address from a token address.
    address public constant token0 = address(1);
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

    uint24 public immutable fee;

    constructor(uint160 sqrtPriceX96, uint128 liquidity_, uint24 fee_) {
        (_sqrtPriceX96, liquidity, fee) = (sqrtPriceX96, liquidity_, fee_);
    }

    function slot0() external view returns (uint160, int24, uint16, uint16, uint16, uint8, bool) {
        return (_sqrtPriceX96, -100, 0, 1, 1, 0, true);
    }
}

/// @dev Aero's slot0 has no fee protocol field, so it returns one value fewer than Uniswap v3.
contract MockAeroPool {
    uint160 private immutable _sqrtPriceX96;
    uint128 public constant liquidity = 77;
    uint24 public constant fee = 138;

    constructor(uint160 sqrtPriceX96) {
        _sqrtPriceX96 = sqrtPriceX96;
    }

    function slot0() external view returns (uint160, int24, uint16, uint16, uint16, bool) {
        return (_sqrtPriceX96, -5, 0, 1, 1, true);
    }
}

contract MockAeroFactory {
    mapping(bytes32 => address) private _pools;

    function set(address a, address b, int24 spacing, address pool) external {
        _pools[keccak256(abi.encode(a, b, spacing))] = pool;
        _pools[keccak256(abi.encode(b, a, spacing))] = pool;
    }

    function tickSpacings() external pure returns (int24[] memory list) {
        list = new int24[](2);
        (list[0], list[1]) = (1, 50);
    }

    function getPool(address a, address b, int24 spacing) external view returns (address) {
        return _pools[keccak256(abi.encode(a, b, spacing))];
    }

    /// @dev The volatile factory's lookup. Stored under spacing 0.
    function getPool(address a, address b) external view returns (address) {
        return _pools[keccak256(abi.encode(a, b, int24(0)))];
    }
}

contract MockRamsesPairFactory {
    address private _pair;

    function set(address pair) external {
        _pair = pair;
    }

    function getPair(address, address, bool stable) external view returns (address) {
        return stable ? address(0) : _pair;
    }

    function pairFee(address) external pure returns (uint256) {
        return 2500;
    }
}

contract MockDlmmPool {
    address public immutable getTokenX;
    uint256 private immutable _price;
    uint128 private immutable _x;
    uint128 private immutable _y;

    constructor(address tokenX, uint256 price, uint128 x, uint128 y) {
        (getTokenX, _price, _x, _y) = (tokenX, price, x, y);
    }

    function getActiveId() external pure returns (uint24) {
        return 8_388_608;
    }

    function getPriceFromId(uint24 id) external view returns (uint256) {
        return id == 8_388_608 ? _price : 0;
    }

    function getReserves() external view returns (uint128, uint128) {
        return (_x, _y);
    }

    function getStaticFeeParameters() external pure returns (uint16, uint16, uint16, uint16, uint24, uint16, uint24) {
        return (5000, 30, 600, 5000, 40_000, 500, 350_000);
    }
}

contract MockDlmmFactory {
    struct PairInfo {
        uint16 binStep;
        address pair;
        bool createdByOwner;
        bool ignoredForRouting;
    }

    PairInfo[] private _pairs;

    function add(uint16 binStep, address pair) external {
        _pairs.push(PairInfo(binStep, pair, true, false));
    }

    function getAllLBPairs(address, address) external view returns (PairInfo[] memory) {
        return _pairs;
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

/// @dev Runs any calls in one transaction, as a relayer that batches payments would.
contract MockBatcher {
    function run(address[] calldata targets, bytes[] calldata data) external {
        for (uint256 i; i < targets.length; ++i) {
            (bool ok, bytes memory result) = targets[i].call(data[i]);
            if (!ok) {
                assembly {
                    revert(add(result, 32), mload(result))
                }
            }
        }
    }
}

/// @dev A contract wallet that approves everything, after burning `burn` gas in its signature check. With `hide` it
///      burns only in real transactions: simulations have no gas price.
contract MockWallet {
    uint256 private immutable _burn;
    bool private immutable _hide;

    constructor(uint256 burn, bool hide) {
        (_burn, _hide) = (burn, hide);
    }

    function isValidSignature(bytes32, bytes calldata) external view returns (bytes4) {
        uint256 start = gasleft();
        if (!(_hide && tx.gasprice == 0)) while (start - gasleft() < _burn) {}
        return this.isValidSignature.selector;
    }
}

/// The parts of a multisig wallet that CANON's refund tool relies on. Signatures are 65 bytes each, in the order of their owners' addresses.
contract MockMultisig {
    address[] private _owners;
    uint256 public getThreshold;

    constructor(address[] memory owners, uint256 threshold) {
        (_owners, getThreshold) = (owners, threshold);
    }

    function getOwners() external view returns (address[] memory) {
        return _owners;
    }

    function isValidSignature(bytes32 digest, bytes calldata signatures) external view returns (bytes4) {
        address last;
        uint256 count = signatures.length / 65;
        for (uint256 i = 0; i < count; i++) {
            bytes calldata one = signatures[i * 65:(i + 1) * 65];
            address signer = ecrecover(digest, uint8(one[64]), bytes32(one[0:32]), bytes32(one[32:64]));
            bool known;
            for (uint256 j = 0; j < _owners.length; j++) known = known || _owners[j] == signer;
            if (!known || signer <= last) return 0xffffffff;
            last = signer;
        }
        return count >= getThreshold ? this.isValidSignature.selector : bytes4(0xffffffff);
    }
}
