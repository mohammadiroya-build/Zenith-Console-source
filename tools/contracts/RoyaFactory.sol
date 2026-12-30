// SPDX-License-Identifier: MIT
pragma solidity ^0.8.28;

import { RoyaToken } from "./RoyaToken.sol";
import { RoyaPool } from "./RoyaPool.sol";

interface IERC20Ops {
    function transfer(address to, uint256 value) external returns (bool);
}

interface IRoyaSwap {
    function setTokenRate(address token, uint256 rate) external;
}

contract RoyaFactory {
    struct TokenInfo {
        address token;
        address pool;
        address creator;
        uint256 supply;
        uint256 createdTs;
    }

    address public immutable tokenImpl;
    address public immutable poolImpl;
    address public swap;
    address public owner;

    mapping(address => uint256) public tokenRate;

    TokenInfo[] private _tokens;
    mapping(address => uint256) private _tokenIndex;
    mapping(address => address) public pools;

    event TokenCreated(
        address indexed token,
        address indexed pool,
        address indexed creator,
        string name,
        string symbol,
        uint256 supply,
        uint256 creatorAmount,
        uint256 zthSeeded
    );
    event PoolCreated(address indexed token, address indexed pool, address indexed creator);
    event SwapUpdated(address indexed swap);

    error ZeroSupply();
    error ZeroAddress();
    error PoolExists();
    error BadCreatorShare();
    error CloneFailed();
    error NotOwner();
    error SwapNotSet();
    error ZeroRate();
    error SeedWithoutPool();
    error TransferFailed();

    uint256 public constant BPS_DENOM = 10000;

    constructor(address tokenImpl_, address poolImpl_) {
        if (tokenImpl_ == address(0) || poolImpl_ == address(0)) revert ZeroAddress();
        tokenImpl = tokenImpl_;
        poolImpl = poolImpl_;
        owner = msg.sender;
    }

    function setSwap(address swap_) external {
        if (msg.sender != owner) revert NotOwner();
        if (swap_ == address(0)) revert ZeroAddress();
        swap = swap_;
        emit SwapUpdated(swap_);
    }

    function tokenCount() external view returns (uint256) {
        return _tokens.length;
    }

    function tokenAt(uint256 index) external view returns (TokenInfo memory) {
        return _tokens[index];
    }

    function getTokenInfo(address token) external view returns (TokenInfo memory) {
        uint256 idx = _tokenIndex[token];
        require(idx != 0, "unknown token");
        return _tokens[idx - 1];
    }

    function createToken(
        string calldata name_,
        string calldata symbol_,
        uint256 supply,
        uint16 creatorBps
    ) external payable returns (address token, address pool) {
        if (supply == 0) revert ZeroSupply();
        if (creatorBps > BPS_DENOM) revert BadCreatorShare();

        uint256 creatorAmount = (supply * creatorBps) / BPS_DENOM;
        uint256 poolAmount = supply - creatorAmount;

        if (msg.value > 0) {
            if (poolAmount == 0) revert SeedWithoutPool();
            if (swap == address(0)) revert SwapNotSet();
        }

        RoyaToken t = RoyaToken(_clone(tokenImpl));
        t.initialize(name_, symbol_, supply);
        token = address(t);

        RoyaPool p = RoyaPool(_clone(poolImpl));
        p.initialize(token);
        pool = address(p);

        _tokens.push(TokenInfo({
            token: token,
            pool: pool,
            creator: msg.sender,
            supply: supply,
            createdTs: block.timestamp
        }));
        _tokenIndex[token] = _tokens.length;
        pools[token] = pool;

        if (msg.value > 0 && poolAmount > 0) {
            uint256 rate = (poolAmount * 1e18) / msg.value;
            if (rate == 0) revert ZeroRate();
            tokenRate[token] = rate;
            if (!IERC20Ops(token).transfer(swap, poolAmount)) revert TransferFailed();
            (bool sent, ) = swap.call{value: msg.value}("");
            if (!sent) revert TransferFailed();
            IRoyaSwap(swap).setTokenRate(token, rate);
        }
        if (creatorAmount > 0) {
            IERC20Ops(token).transfer(msg.sender, creatorAmount);
        }

        emit TokenCreated(token, pool, msg.sender, name_, symbol_, supply, creatorAmount, msg.value);
    }

    function createPool(address token) external returns (address pool) {
        if (token == address(0)) revert ZeroAddress();
        if (pools[token] != address(0)) revert PoolExists();

        RoyaPool p = RoyaPool(_clone(poolImpl));
        p.initialize(token);
        pool = address(p);
        pools[token] = pool;

        emit PoolCreated(token, pool, msg.sender);
    }

    function _clone(address impl) internal returns (address proxy) {
        bytes20 target = bytes20(impl);
        assembly {
            let ptr := mload(0x40)
            mstore(ptr, 0x3d602d80600a3d3981f3363d3d373d3d3d363d73000000000000000000000000)
            mstore(add(ptr, 0x14), target)
            mstore(add(ptr, 0x28), 0x5af43d82803e903d91602b57fd5bf30000000000000000000000000000000000)
            proxy := create(0, ptr, 0x37)
        }
        if (proxy == address(0)) revert CloneFailed();
    }
}
