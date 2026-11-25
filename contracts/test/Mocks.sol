// SPDX-License-Identifier: MIT
pragma solidity 0.8.28;

interface IERC721ReceiverMin {
    function onERC721Received(address, address, uint256, bytes calldata) external returns (bytes4);
}

/// @dev Minimal circuit NFT. Every instance has the same runtime code; the tests append a trailer to it with
///      `vm.etch` to stand in for a processor's compiler metadata (foundry.toml strips the real metadata).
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

/// @dev A hub as before the upgrade of 2026-11-18, as far as the desk's processor rule goes: it names a factory but
///      has none of the code rule getters.
contract MockHubWithoutCodeRule {
    address public immutable factory;

    constructor(address factory_) {
        factory = factory_;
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

    error ContractHolder();
    error EmptyKey();

    struct KeyRecord {
        bytes32 key;
        address holder;
        uint32 version;
    }

    uint256 public constant MAX_PAYLOAD = 16_000;
    address public immutable factory;
    // the hub's processor code rule (exact code length, keccak256 of the code's first prefix-length bytes)
    uint256 public immutable circuitCodeLength;
    uint256 public immutable circuitCodePrefixLength;
    bytes32 public immutable circuitCodePrefix;
    mapping(address => bool) public opened;
    mapping(bytes32 => uint256) public inboxCount;
    mapping(bytes32 => mapping(uint256 => Entry)) private _inbox;
    mapping(address container => KeyRecord) public keys;

    // a hub upgraded to lie: container and current holder per (circuits, tokenId)
    mapping(bytes32 => address) public accountOverride;
    mapping(bytes32 => address) public currentOverride;

    // optional re-entry during send
    address public reenterTarget;
    bytes public reenterData;

    constructor(address factory_, uint256 codeLength_, uint256 prefixLength_, bytes32 prefix_) {
        factory = factory_;
        circuitCodeLength = codeLength_;
        circuitCodePrefixLength = prefixLength_;
        circuitCodePrefix = prefix_;
    }

    function setOpened(address container, bool v) external {
        opened[container] = v;
    }

    function setReenter(address target, bytes calldata data) external {
        reenterTarget = target;
        reenterData = data;
    }

    function setAccountOverride(address circuits, uint256 tokenId, address container) external {
        accountOverride[keccak256(abi.encode(circuits, tokenId))] = container;
    }

    function setCurrentOverride(address circuits, uint256 tokenId, address current) external {
        currentOverride[keccak256(abi.encode(circuits, tokenId))] = current;
    }

    function accountOf(address circuits, uint256 tokenId) public view returns (address) {
        address o = accountOverride[keccak256(abi.encode(circuits, tokenId))];
        if (o != address(0)) return o;
        return address(uint160(uint256(keccak256(abi.encode("container", circuits, tokenId)))));
    }

    function endpointOf(address container) public view returns (bytes32) {
        return bytes32((block.chainid << 160) | uint256(uint160(container)));
    }

    function _current(address circuits, uint256 tokenId) internal view returns (address c) {
        c = currentOverride[keccak256(abi.encode(circuits, tokenId))];
        if (c != address(0)) return c;
        try MockCircuits(circuits).ownerOf(tokenId) returns (address o) {
            c = o;
        } catch {}
    }

    function _genuine(address circuits) internal view returns (bool) {
        if (circuits.code.length != circuitCodeLength) return false;
        uint256 n = circuitCodePrefixLength;
        bytes32 h;
        assembly ("memory-safe") {
            let p := mload(0x40)
            extcodecopy(circuits, p, 0, n)
            h := keccak256(p, n)
        }
        return h == circuitCodePrefix && MockFactory(factory).isCPU(circuits);
    }

    /// Same rule as the real hub: the caller is the current holder and a plain account; a new publish replaces the
    /// record and bumps the version.
    function publishKey(address circuits, uint256 tokenId, bytes32 key) external {
        if (key == bytes32(0)) revert EmptyKey();
        if (!_genuine(circuits)) revert NotCPU();
        if (_current(circuits, tokenId) != msg.sender) revert NotHolder();
        if (msg.sender.code.length != 0) revert ContractHolder();
        KeyRecord storage r = keys[accountOf(circuits, tokenId)];
        r.key = key;
        r.holder = msg.sender;
        r.version += 1;
    }

    /// Same `usable` rule as the real hub: a key exists, its publisher is still the current holder, the holder is a
    /// plain account, the circuits are genuine. Key fields are zero unless usable.
    function keyFor(address circuits, uint256 tokenId) external view returns (KeyView memory v) {
        v.container = accountOf(circuits, tokenId);
        v.endpoint = endpointOf(v.container);
        v.opened = opened[v.container];
        v.current = _current(circuits, tokenId);
        KeyRecord storage r = keys[v.container];
        v.version = r.version;
        v.usable = r.key != bytes32(0) && v.current != address(0) && r.holder == v.current
            && v.current.code.length == 0 && _genuine(circuits);
        if (v.usable) {
            v.suite = 1;
            v.key = r.key;
            v.chains = 4;
        }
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
        if (!_genuine(circuits)) revert NotCPU();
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

/// @dev Withdrawal recipient that tries to withdraw again from inside receive(). It can also act as a caller
///      (site holder or desk owner) through `exec`.
contract Reenterer {
    address public target;
    bytes public data;
    bytes public lastError;
    uint256 public received;

    function arm(address target_, bytes calldata data_) external {
        target = target_;
        data = data_;
    }

    function exec(address to, bytes calldata call) external {
        (bool ok, bytes memory ret) = to.call(call);
        if (!ok) {
            assembly {
                revert(add(ret, 0x20), mload(ret))
            }
        }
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
