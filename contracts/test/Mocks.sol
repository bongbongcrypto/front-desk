// SPDX-License-Identifier: MIT
pragma solidity 0.8.28;

interface IERC721ReceiverMin {
    function onERC721Received(address, address, uint256, bytes calldata) external returns (bytes4);
}

/// @dev Minimal circuit NFT. Every instance has the same runtime code, so all share one code hash.
///      An optional hook is called during transferFrom to test re-entry through the NFT.
contract MockCircuits {
    mapping(uint256 => address) private _owners;
    address public hookTarget;
    bytes public hookData;
    bytes public hookResult;
    bool public hookOk;

    function mint(address to, uint256 id) external {
        _owners[id] = to;
    }

    function burn(uint256 id) external {
        delete _owners[id];
    }

    function setHook(address target, bytes calldata data) external {
        hookTarget = target;
        hookData = data;
    }

    function ownerOf(uint256 id) external view returns (address o) {
        o = _owners[id];
        require(o != address(0), "no owner");
    }

    function transferFrom(address from, address to, uint256 id) public {
        require(_owners[id] == from && msg.sender == from, "not allowed");
        _owners[id] = to;
        if (hookTarget != address(0)) {
            (hookOk, hookResult) = hookTarget.call(hookData);
        }
    }

    function safeTransferFrom(address from, address to, uint256 id) external {
        transferFrom(from, to, id);
        if (to.code.length > 0) {
            require(
                IERC721ReceiverMin(to).onERC721Received(msg.sender, from, id, "")
                    == IERC721ReceiverMin.onERC721Received.selector,
                "refused"
            );
        }
    }
}

contract MockFactory {
    mapping(address => bool) public isCPU;

    function register(address cpu) external {
        isCPU[cpu] = true;
    }
}

/// @dev Hub with the same authorisation rules and errors as the real one for the parts the desk touches.
contract MockHub {
    struct KeyView {
        address container;
        bytes32 endpoint;
        bool opened;
        address current;
        uint8 suite;
        uint16 keyIndex;
        bytes32 key;
        bool usable;
        uint32 version;
        uint64 chains;
    }

    struct Entry {
        address from;
        uint56 blockNumber;
        uint40 timestamp;
        bytes32 digest;
    }

    error NotCPU();
    error NotHolder();
    error NotOpened();
    error EmptyPayload();
    error PayloadTooLarge(uint256 size, uint256 max);
    error BadEndpoint();

    event Sent(bytes32 indexed to, address indexed from, bytes32 indexed ref, uint256 inboxIndex, bytes payload);

    uint256 public constant MAX_PAYLOAD = 16_000;
    address public immutable factory;
    bytes32 public immutable circuitCodehash;
    mapping(address => bool) public opened;
    mapping(bytes32 => uint256) public inboxCount;
    mapping(bytes32 => mapping(uint256 => Entry)) private _inbox;

    // optional re-entry during send
    address public reenterTarget;
    bytes public reenterData;

    constructor(address factory_, bytes32 codehash_) {
        factory = factory_;
        circuitCodehash = codehash_;
    }

    function setOpened(address container, bool v) external {
        opened[container] = v;
    }

    function setReenter(address target, bytes calldata data) external {
        reenterTarget = target;
        reenterData = data;
    }

    function accountOf(address circuits, uint256 tokenId) public pure returns (address) {
        return address(uint160(uint256(keccak256(abi.encode("container", circuits, tokenId)))));
    }

    function endpointOf(address container) public view returns (bytes32) {
        return bytes32((block.chainid << 160) | uint256(uint160(container)));
    }

    function keyFor(address circuits, uint256 tokenId) external view returns (KeyView memory v) {
        v.container = accountOf(circuits, tokenId);
        v.endpoint = endpointOf(v.container);
        v.opened = opened[v.container];
        try MockCircuits(circuits).ownerOf(tokenId) returns (address o) {
            v.current = o;
        } catch {}
    }

    function inboxAt(bytes32 to, uint256 i) external view returns (Entry memory) {
        return _inbox[to][i];
    }

    function send(address circuits, uint256 tokenId, bytes32 to, bytes32 ref, bytes calldata payload)
        external
        returns (uint256 inboxIndex)
    {
        uint256 v = uint256(to);
        if (v >> 224 != 0 || (v >> 160) == 0 || uint160(v) == 0) revert BadEndpoint();
        if (payload.length == 0) revert EmptyPayload();
        if (payload.length > MAX_PAYLOAD) revert PayloadTooLarge(payload.length, MAX_PAYLOAD);
        if (circuits.codehash != circuitCodehash || !MockFactory(factory).isCPU(circuits)) revert NotCPU();
        if (MockCircuits(circuits).ownerOf(tokenId) != msg.sender) revert NotHolder();
        address from = accountOf(circuits, tokenId);
        if (!opened[from]) revert NotOpened();
        if (reenterTarget != address(0)) {
            (bool ok, bytes memory ret) = reenterTarget.call(reenterData);
            if (!ok) {
                assembly {
                    revert(add(ret, 0x20), mload(ret))
                }
            }
        }
        inboxIndex = inboxCount[to];
        _inbox[to][inboxIndex] = Entry({
            from: from,
            blockNumber: uint56(block.number),
            timestamp: uint40(block.timestamp),
            digest: keccak256(abi.encodePacked(ref, keccak256(payload)))
        });
        inboxCount[to] = inboxIndex + 1;
        emit Sent(to, from, ref, inboxIndex, payload);
    }
}

/// @dev Withdrawal recipient that tries to withdraw again from inside receive().
contract Reenterer {
    address public target;
    bytes public data;
    bytes public lastError;
    uint256 public received;

    function arm(address target_, bytes calldata data_) external {
        target = target_;
        data = data_;
    }

    receive() external payable {
        received += msg.value;
        if (target != address(0)) {
            (bool ok, bytes memory ret) = target.call(data);
            if (!ok) lastError = ret;
        }
    }
}

/// @dev Recipient that refuses native transfers.
contract Refuser {
    receive() external payable {
        revert("no");
    }
}
