// SPDX-License-Identifier: MIT
pragma solidity ^0.8.28;

interface IERC20GiftOps {
    function transfer(address to, uint256 value) external returns (bool);
    function transferFrom(address from, address to, uint256 value) external returns (bool);
}

contract RoyaGifts {
    enum Status { None, Active, Redeemed, Cancelled }

    struct Gift {
        address token;
        uint256 amount;
        address creator;
        address signer;
        uint64 expiresAt;
        uint64 nonce;
        Status status;
    }

    bytes32 public constant DOMAIN_TYPEHASH =
        keccak256("EIP712Domain(string name,string version,uint256 chainId,address verifyingContract)");
    bytes32 public constant CLAIM_TYPEHASH = keccak256("Claim(bytes32 giftId,address recipient,uint256 nonce)");
    string public constant NAME = "ZenithGifts";
    string public constant VERSION = "1";

    bytes32 public constant ACCEPT_TYPEHASH =
        keccak256("AcceptGift(bytes32 giftId,address recipient,uint256 nonce,uint256 deadline)");

    mapping(bytes32 => Gift) public gifts;
    address public immutable owner;

    uint256 private _unlocked = 1;

    event GiftCreated(
        bytes32 indexed giftId,
        address indexed creator,
        address token,
        uint256 amount,
        address signer,
        uint64 expiresAt
    );
    event GiftRedeemed(bytes32 indexed giftId, address indexed recipient, address indexed executor);
    event GiftCancelled(bytes32 indexed giftId);
    event ClaimGasFunded(bytes32 indexed giftId, address indexed relay, uint256 amount);

    error BadSignature();
    error BadRecipientSignature();
    error SignatureExpired();
    error MissingGasBudget();
    error BadNonce();
    error GiftAlreadyExists();
    error GiftExpired();
    error GiftNotActive();
    error GiftNotFound();
    error NotCreator();
    error Reentrancy();
    error TransferFailed();
    error ZeroAmount();
    error ZeroRecipient();
    error ZeroSigner();
    error ZeroToken();

    modifier lock() {
        if (_unlocked != 1) revert Reentrancy();
        _unlocked = 2;
        _;
        _unlocked = 1;
    }

    constructor() {
        owner = msg.sender;
    }

    function domainSeparator() public view returns (bytes32) {
        return keccak256(
            abi.encode(
                DOMAIN_TYPEHASH,
                keccak256(bytes(NAME)),
                keccak256(bytes(VERSION)),
                block.chainid,
                address(this)
            )
        );
    }

    function createSponsoredGift(
        bytes32 giftId,
        address signer,
        uint64 expiresAt,
        uint256 amount
    ) external payable lock {
        if (amount == 0) revert ZeroAmount();
        if (signer == address(0)) revert ZeroSigner();
        if (msg.value <= amount) revert MissingGasBudget();
        _create(giftId, address(0), amount, signer, expiresAt);
        _fundRelay(giftId, signer, msg.value - amount);
    }

    function createSponsoredTokenGift(
        bytes32 giftId,
        address token,
        uint256 amount,
        address signer,
        uint64 expiresAt
    ) external payable lock {
        if (amount == 0) revert ZeroAmount();
        if (token == address(0)) revert ZeroToken();
        if (signer == address(0)) revert ZeroSigner();
        if (msg.value == 0) revert MissingGasBudget();
        if (!IERC20GiftOps(token).transferFrom(msg.sender, address(this), amount)) revert TransferFailed();
        _create(giftId, token, amount, signer, expiresAt);
        _fundRelay(giftId, signer, msg.value);
    }

    function _fundRelay(bytes32 giftId, address relay, uint256 amount) private {
        (bool sent, ) = relay.call{value: amount}("");
        if (!sent) revert TransferFailed();
        emit ClaimGasFunded(giftId, relay, amount);
    }

    function _create(
        bytes32 giftId,
        address token,
        uint256 amount,
        address signer,
        uint64 expiresAt
    ) private {
        if (gifts[giftId].status != Status.None) revert GiftAlreadyExists();
        if (expiresAt != 0 && expiresAt < block.timestamp) revert GiftExpired();
        gifts[giftId] = Gift({
            token: token,
            amount: amount,
            creator: msg.sender,
            signer: signer,
            expiresAt: expiresAt,
            nonce: 0,
            status: Status.Active
        });
        emit GiftCreated(giftId, msg.sender, token, amount, signer, expiresAt);
    }

    function redeemSigned(
        bytes32 giftId,
        address recipient,
        uint64 nonce,
        bytes calldata signature,
        uint256 deadline,
        bytes calldata recipientSignature
    ) external lock {
        if (block.timestamp > deadline) revert SignatureExpired();
        bytes32 digest = keccak256(abi.encodePacked(
            "\x19\x01",
            domainSeparator(),
            keccak256(abi.encode(ACCEPT_TYPEHASH, giftId, recipient, nonce, deadline))
        ));
        if (recipient == address(0) || _recover(digest, recipientSignature) != recipient) {
            revert BadRecipientSignature();
        }
        _redeem(giftId, recipient, nonce, signature);
    }

    function _redeem(
        bytes32 giftId,
        address recipient,
        uint64 nonce,
        bytes calldata signature
    ) private {
        Gift storage g = gifts[giftId];
        if (g.status == Status.None) revert GiftNotFound();
        if (g.status != Status.Active) revert GiftNotActive();
        if (g.expiresAt != 0 && block.timestamp > g.expiresAt) revert GiftExpired();
        if (recipient == address(0)) revert ZeroRecipient();
        if (g.nonce != nonce) revert BadNonce();

        bytes32 digest = keccak256(abi.encodePacked(
            "\x19\x01",
            domainSeparator(),
            keccak256(abi.encode(CLAIM_TYPEHASH, giftId, recipient, nonce))
        ));
        address recovered = _recover(digest, signature);
        if (recovered == address(0) || recovered != g.signer) revert BadSignature();

        g.status = Status.Redeemed;

        if (g.token == address(0)) {
            (bool sent, ) = recipient.call{value: g.amount}("");
            if (!sent) revert TransferFailed();
        } else {
            if (!IERC20GiftOps(g.token).transfer(recipient, g.amount)) revert TransferFailed();
        }
        emit GiftRedeemed(giftId, recipient, msg.sender);
    }

    function cancelGift(bytes32 giftId) external lock {
        Gift storage g = gifts[giftId];
        if (g.status == Status.None) revert GiftNotFound();
        if (msg.sender != g.creator) revert NotCreator();
        if (g.status != Status.Active) revert GiftNotActive();
        g.status = Status.Cancelled;
        if (g.token == address(0)) {
            (bool sent, ) = g.creator.call{value: g.amount}("");
            if (!sent) revert TransferFailed();
        } else {
            if (!IERC20GiftOps(g.token).transfer(g.creator, g.amount)) revert TransferFailed();
        }
        emit GiftCancelled(giftId);
    }

    function getGift(bytes32 giftId)
        external
        view
        returns (
            address token,
            uint256 amount,
            address creator,
            address signer,
            uint64 expiresAt,
            uint64 nonce,
            Status status
        )
    {
        Gift storage g = gifts[giftId];
        return (g.token, g.amount, g.creator, g.signer, g.expiresAt, g.nonce, g.status);
    }

    function _recover(bytes32 digest, bytes calldata signature) private pure returns (address) {
        if (signature.length != 65) return address(0);
        bytes32 r;
        bytes32 s;
        uint8 v;
        assembly {
            r := calldataload(signature.offset)
            s := calldataload(add(signature.offset, 32))
            v := byte(0, calldataload(add(signature.offset, 64)))
        }
        if (v < 27) {
            if (v > 1) return address(0);
            v += 27;
        }
        if (uint256(s) > 0x7FFFFFFFFFFFFFFFFFFFFFFFFFFFFFFF5D576E7357A4501DDFE92F46681B20A0) return address(0);
        return ecrecover(digest, v, r, s);
    }
}
