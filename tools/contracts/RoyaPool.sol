// SPDX-License-Identifier: MIT
pragma solidity ^0.8.28;

interface IERC20 {
    function transfer(address to, uint256 value) external returns (bool);
    function transferFrom(address from, address to, uint256 value) external returns (bool);
    function balanceOf(address who) external view returns (uint256);
    function approve(address spender, uint256 value) external returns (bool);
}

contract RoyaPool {
    address public token;
    address public factory;

    uint256 private constant MINIMUM_LIQUIDITY = 1000;
    uint256 private constant FEE_NUM = 997;

    uint256 public reserveZth;
    uint256 public reserveTok;

    uint256 public totalLiquidity;
    mapping(address => uint256) public liquidityOf;

    event Sync(uint256 reserveZth, uint256 reserveTok);
    event Swap(address indexed user, bool zthIn, uint256 amountIn, uint256 amountOut, address indexed to);
    event LiquidityAdded(address indexed provider, uint256 zthAdded, uint256 tokAdded, uint256 liquidityMinted);
    event LiquidityRemoved(address indexed provider, uint256 zthOut, uint256 tokOut, uint256 liquidityBurned);

    error Expired();
    error ZeroAmount();
    error ZeroLiquidity();
    error NotEnoughLiquidity();
    error InsufficientLiquidity();
    error Slippage();
    error TransferFailed();
    error ZeroAddress();

    uint256 private unlocked;

    modifier lock() {
        require(unlocked == 1, "reentrancy");
        unlocked = 2;
        _;
        unlocked = 1;
    }

    function initialize(address token_) external {
        require(token == address(0), "already initialized");
        require(unlocked == 0, "already initialized");
        require(token_ != address(0), "zero token");
        token = token_;
        factory = msg.sender;
        unlocked = 1;
    }

    function liquidityVersion() external pure returns (uint256) {
        return 2;
    }

    function getReserves() external view returns (uint256, uint256) {
        return (reserveZth, reserveTok);
    }

    function addLiquidity(uint256 tokenAmount, address for_) external payable lock returns (uint256 minted) {
        if (msg.value == 0 || tokenAmount == 0) revert ZeroLiquidity();
        if (for_ == address(0)) revert ZeroAddress();
        if (!IERC20(token).transferFrom(msg.sender, address(this), tokenAmount)) revert TransferFailed();

        if (totalLiquidity == 0) {
            minted = _sqrt(msg.value * tokenAmount);
            if (minted <= MINIMUM_LIQUIDITY) revert ZeroLiquidity();
            totalLiquidity += MINIMUM_LIQUIDITY;
            minted -= MINIMUM_LIQUIDITY;
        } else {
            minted = _min(
                (msg.value * totalLiquidity) / reserveZth,
                (tokenAmount * totalLiquidity) / reserveTok
            );
        }
        if (minted == 0) revert ZeroLiquidity();

        liquidityOf[for_] += minted;
        totalLiquidity += minted;
        reserveZth += msg.value;
        reserveTok += tokenAmount;
        emit Sync(reserveZth, reserveTok);
        emit LiquidityAdded(for_, msg.value, tokenAmount, minted);
    }

    function removeLiquidity(uint256 liquidityAmount, uint256 minZth, uint256 minTok, uint64 deadline) external lock {
        if (deadline < block.timestamp) revert Expired();
        if (liquidityAmount == 0) revert ZeroAmount();
        if (liquidityOf[msg.sender] < liquidityAmount) revert NotEnoughLiquidity();
        uint256 zthOut = (liquidityAmount * reserveZth) / totalLiquidity;
        uint256 tokOut = (liquidityAmount * reserveTok) / totalLiquidity;
        if (zthOut < minZth || tokOut < minTok) revert Slippage();

        liquidityOf[msg.sender] -= liquidityAmount;
        totalLiquidity -= liquidityAmount;
        reserveZth -= zthOut;
        reserveTok -= tokOut;
        (bool sent, ) = msg.sender.call{value: zthOut}("");
        if (!sent) revert TransferFailed();
        if (!IERC20(token).transfer(msg.sender, tokOut)) revert TransferFailed();
        emit Sync(reserveZth, reserveTok);
        emit LiquidityRemoved(msg.sender, zthOut, tokOut, liquidityAmount);
    }

    function swapExactZthForToken(uint256 minTokOut, uint64 deadline) external payable lock {
        if (deadline < block.timestamp) revert Expired();
        uint256 amountIn = msg.value;
        if (amountIn == 0) revert ZeroAmount();
        if (reserveZth == 0 || reserveTok == 0) revert InsufficientLiquidity();

        uint256 inWithFee = (amountIn * FEE_NUM) / 1000;
        uint256 out = (inWithFee * reserveTok) / (reserveZth + inWithFee);
        if (out < minTokOut) revert Slippage();

        reserveZth += amountIn;
        reserveTok -= out;
        if (!IERC20(token).transfer(msg.sender, out)) revert TransferFailed();
        emit Sync(reserveZth, reserveTok);
        emit Swap(msg.sender, true, amountIn, out, msg.sender);
    }

    function swapExactTokenForZth(uint256 amountIn, uint256 minZthOut, uint64 deadline) external lock {
        if (deadline < block.timestamp) revert Expired();
        if (amountIn == 0) revert ZeroAmount();
        if (reserveZth == 0 || reserveTok == 0) revert InsufficientLiquidity();

        uint256 inWithFee = (amountIn * FEE_NUM) / 1000;
        uint256 out = (inWithFee * reserveZth) / (reserveTok + inWithFee);
        if (out < minZthOut) revert Slippage();

        if (!IERC20(token).transferFrom(msg.sender, address(this), amountIn)) revert TransferFailed();
        reserveTok += amountIn;
        reserveZth -= out;
        (bool sent, ) = msg.sender.call{value: out}("");
        if (!sent) revert TransferFailed();
        emit Sync(reserveZth, reserveTok);
        emit Swap(msg.sender, false, amountIn, out, msg.sender);
    }

    function _sqrt(uint256 y) internal pure returns (uint256 z) {
        if (y > 3) {
            z = y;
            uint256 x = y / 2 + 1;
            while (x < z) {
                z = x;
                x = (y / x + x) / 2;
            }
        } else if (y != 0) {
            z = 1;
        }
    }

    function _min(uint256 a, uint256 b) internal pure returns (uint256) {
        return a < b ? a : b;
    }
}
