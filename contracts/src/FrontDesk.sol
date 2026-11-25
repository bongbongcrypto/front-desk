// SPDX-License-Identifier: MIT
pragma solidity 0.8.28;

/// @notice The parts of the TapeSend / DeWEB hub the desk uses.
interface ITapeSendHub {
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

    function send(address circuits, uint256 tokenId, bytes32 to, bytes32 ref, bytes calldata payload)
        external
        returns (uint256 inboxIndex);
    function keyFor(address circuits, uint256 tokenId) external view returns (KeyView memory);
    function accountOf(address circuits, uint256 tokenId) external view returns (address);
    function endpointOf(address container) external view returns (bytes32);
    function factory() external view returns (address);
    /// The hub's rule for a genuine processor: exact runtime code length, and keccak256 of the code's first
    /// `circuitCodePrefixLength()` bytes (the part before the compiler metadata) equal to `circuitCodePrefix()`.
    function circuitCodeLength() external view returns (uint256);
    function circuitCodePrefixLength() external view returns (uint256);
    function circuitCodePrefix() external view returns (bytes32);
}

interface IProcessorFactory {
    function isCPU(address) external view returns (bool);
}

interface ICircuits {
    function ownerOf(uint256 tokenId) external view returns (address);
    function transferFrom(address from, address to, uint256 tokenId) external;
}

/// @title FrontDesk
/// @notice Holds one TapeOut circuit with an opened container and passes on notes that a visitor's browser has
///         already sealed to a site owner's TapeSend key, so a wallet without a circuit can write to a site that
///         switched the desk on. Each note pays postage, split between the site and the desk, withdrawn by pull.
/// @dev Not upgradeable. The hub is treated as untrusted: state is written before calling it and every
///      state-changing function holds one lock. Specification: SPEC.md.
contract FrontDesk {
    uint256 public constant MAX_DESK_SHARE_BPS = 5_000;
    uint256 public constant MAX_POSTAGE = 1 ether;
    uint256 public constant MAX_RATE_INTERVAL = 1 days;
    uint256 private constant BPS = 10_000;

    struct Site {
        address circuits;
        uint96 floor; // lowest postage this site accepts, in wei
        uint256 tokenId;
        address holder; // the holder who switched the desk on
        bool on;
    }

    struct Receipt {
        address sender;
        uint64 at;
        uint96 postage;
        uint96 siteShare;
    }

    ITapeSendHub public immutable hub;
    address public immutable owner;
    address public immutable deskCircuits;
    uint256 public immutable deskTokenId;
    uint256 public immutable deskShareBps;
    uint256 public immutable minPostage;
    uint256 public immutable rateInterval;
    /// The processor code rule, fixed at deploy and checked against the hub's own getters then.
    uint256 public immutable circuitCodeLength;
    uint256 public immutable circuitCodePrefixLength;
    bytes32 public immutable circuitCodePrefix;

    bool public retired;
    uint256 public deskBalance;
    uint256 public deliveries;
    mapping(bytes32 site => Site) private _sites;
    mapping(bytes32 site => uint256) public siteBalance;
    mapping(address sender => uint256) public lastSentAt;
    mapping(bytes32 site => mapping(uint256 inboxIndex => Receipt)) private _receipts;
    /// @notice Whether a note with this hub digest (keccak256(ref ‖ keccak256(payload))) was delivered to the site.
    mapping(bytes32 site => mapping(bytes32 digest => bool)) public delivered;

    uint256 private _lock = 1;

    event SiteSwitchedOn(
        bytes32 indexed site, address indexed circuits, uint256 indexed tokenId, address holder, uint256 floor
    );
    event SiteSwitchedOff(bytes32 indexed site, address indexed by);
    event Delivered(
        bytes32 indexed site,
        uint256 indexed inboxIndex,
        address indexed sender,
        bytes32 ref,
        uint256 postage,
        uint256 siteShare,
        uint256 deskShare
    );
    event SiteWithdrawn(bytes32 indexed site, address indexed holder, address to, uint256 amount);
    event DeskWithdrawn(address to, uint256 amount);
    event DeskRetiredTo(address to);

    error ZeroAddress();
    error NotAContract();
    error ShareTooHigh(uint256 bps, uint256 max);
    error BadMinPostage(uint256 minPostage);
    error IntervalTooLong(uint256 interval, uint256 max);
    error NotCPU();
    error BadCodeRule();
    error CodeRuleMismatch();
    error NotOpened();
    error NotSiteHolder();
    error NotOwner();
    error PostageBelowMinimum(uint256 postage, uint256 minPostage);
    error PostageTooHigh(uint256 postage, uint256 max);
    error UnknownSite();
    error SiteOff();
    error SiteHolderChanged();
    error PostageTooLow(uint256 sent, uint256 floor);
    error RateLimited(uint256 nextAllowedAt);
    error DeskNotReady();
    error DeskRetired();
    error NothingToWithdraw();
    error TransferFailed();
    error Reentrancy();
    error WrongNFT();
    error SiteBound();
    error DuplicateNote();
    error NoUsableKey();
    error SiteKeyChanged();

    modifier locked() {
        if (_lock != 1) revert Reentrancy();
        _lock = 2;
        _;
        _lock = 1;
    }

    modifier onlyOwner() {
        if (msg.sender != owner) revert NotOwner();
        _;
    }

    constructor(
        address hub_,
        address owner_,
        address deskCircuits_,
        uint256 deskTokenId_,
        uint256 deskShareBps_,
        uint256 minPostage_,
        uint256 rateInterval_,
        uint256 codeLength_,
        uint256 prefixLength_,
        bytes32 prefixHash_
    ) {
        if (hub_ == address(0) || owner_ == address(0) || deskCircuits_ == address(0)) revert ZeroAddress();
        if (hub_.code.length == 0) revert NotAContract();
        if (deskShareBps_ > MAX_DESK_SHARE_BPS) revert ShareTooHigh(deskShareBps_, MAX_DESK_SHARE_BPS);
        if (minPostage_ == 0 || minPostage_ > MAX_POSTAGE) revert BadMinPostage(minPostage_);
        if (rateInterval_ > MAX_RATE_INTERVAL) revert IntervalTooLong(rateInterval_, MAX_RATE_INTERVAL);
        if (prefixLength_ == 0 || prefixLength_ > codeLength_) revert BadCodeRule();
        hub = ITapeSendHub(hub_);
        if (ITapeSendHub(hub_).circuitCodeLength() != codeLength_) revert CodeRuleMismatch();
        if (ITapeSendHub(hub_).circuitCodePrefixLength() != prefixLength_) revert CodeRuleMismatch();
        if (ITapeSendHub(hub_).circuitCodePrefix() != prefixHash_) revert CodeRuleMismatch();
        circuitCodeLength = codeLength_;
        circuitCodePrefixLength = prefixLength_;
        circuitCodePrefix = prefixHash_;
        if (!_genuine(deskCircuits_)) revert NotCPU();
        owner = owner_;
        deskCircuits = deskCircuits_;
        deskTokenId = deskTokenId_;
        deskShareBps = deskShareBps_;
        minPostage = minPostage_;
        rateInterval = rateInterval_;
    }

    // ------------------------------------------------------------------ sites

    /// @notice Switch the desk on for a site (or change its postage floor). Only the site circuit's current holder,
    ///         with a usable TapeSend key. A site is bound to its (circuits, tokenId) the first time and never rebound.
    /// @param floor lowest postage the site accepts, in wei
    /// @return site the site's TapeSend endpoint, derived on chain
    function switchOn(address circuits, uint256 tokenId, uint256 floor) external locked returns (bytes32 site) {
        if (retired) revert DeskRetired();
        if (!_genuine(circuits)) revert NotCPU();
        ITapeSendHub.KeyView memory v = hub.keyFor(circuits, tokenId);
        if (!v.opened) revert NotOpened();
        if (v.current != msg.sender || _holderOf(circuits, tokenId) != msg.sender) revert NotSiteHolder();
        if (!v.usable) revert NoUsableKey();
        if (floor < minPostage) revert PostageBelowMinimum(floor, minPostage);
        if (floor > MAX_POSTAGE) revert PostageTooHigh(floor, MAX_POSTAGE);
        site = hub.endpointOf(hub.accountOf(circuits, tokenId));
        Site storage bound = _sites[site];
        if (bound.circuits != address(0) && (bound.circuits != circuits || bound.tokenId != tokenId)) {
            revert SiteBound();
        }
        _sites[site] =
            Site({circuits: circuits, floor: uint96(floor), tokenId: tokenId, holder: msg.sender, on: true});
        emit SiteSwitchedOn(site, circuits, tokenId, msg.sender, floor);
    }

    /// @notice Switch the desk off for a site. Only the site circuit's current holder. Allowed after retire.
    function switchOff(bytes32 site) external locked {
        Site storage s = _known(site);
        if (_holderOf(s.circuits, s.tokenId) != msg.sender) revert NotSiteHolder();
        s.on = false;
        emit SiteSwitchedOff(site, msg.sender);
    }

    // ------------------------------------------------------------------ notes

    /// @notice Deliver a sealed note to a site's TapeSend inbox. `msg.value` is the postage: at least the site's
    ///         floor and at most MAX_POSTAGE. All of it is split between the site and the desk.
    /// @param site the site's endpoint (as returned by switchOn / read from SiteSwitchedOn)
    /// @param ref passed to the hub unchanged (bound into the sealed context); 0, or the id of a message replied to
    /// @param payload the TAP-10 payload, passed to the hub unchanged
    /// @param siteKey the site's TapeSend key the payload was sealed to; refused unless it is still the site's usable
    ///        key, so a note sealed before a sale or a key change is not charged and not delivered
    /// @return inboxIndex the note's index in the site's inbox
    function submit(bytes32 site, bytes32 ref, bytes calldata payload, bytes32 siteKey)
        external
        payable
        locked
        returns (uint256 inboxIndex)
    {
        if (retired) revert DeskRetired();
        if (_holderOf(deskCircuits, deskTokenId) != address(this)) revert DeskNotReady();
        Site storage s = _sites[site];
        if (s.circuits == address(0)) revert UnknownSite();
        if (!s.on) revert SiteOff();
        if (_holderOf(s.circuits, s.tokenId) != s.holder) revert SiteHolderChanged();
        {
            ITapeSendHub.KeyView memory v = hub.keyFor(s.circuits, s.tokenId);
            if (!v.usable || v.key != siteKey) revert SiteKeyChanged();
        }
        uint256 postage = msg.value;
        if (postage < s.floor) revert PostageTooLow(postage, s.floor);
        if (postage > MAX_POSTAGE) revert PostageTooHigh(postage, MAX_POSTAGE);
        {
            uint256 last = lastSentAt[msg.sender];
            if (last != 0 && block.timestamp < last + rateInterval) revert RateLimited(last + rateInterval);
        }
        bytes32 digest = keccak256(abi.encodePacked(ref, keccak256(payload))); // the hub's digest of this note
        if (delivered[site][digest]) revert DuplicateNote();

        // effects before the hub call
        delivered[site][digest] = true;
        lastSentAt[msg.sender] = block.timestamp;
        uint256 deskShare = postage * deskShareBps / BPS; // rounded down; the remainder goes to the site
        uint256 siteShare = postage - deskShare;
        deskBalance += deskShare;
        siteBalance[site] += siteShare;
        deliveries += 1;

        inboxIndex = hub.send(deskCircuits, deskTokenId, site, ref, payload);

        _receipts[site][inboxIndex] = Receipt({
            sender: msg.sender, at: uint64(block.timestamp), postage: uint96(postage), siteShare: uint96(siteShare)
        });
        emit Delivered(site, inboxIndex, msg.sender, ref, postage, siteShare, deskShare);
    }

    // ------------------------------------------------------------------ money out (pull)

    /// @notice The site circuit's current holder withdraws the site's share.
    function withdrawSite(bytes32 site, address payable to) external locked {
        Site storage s = _known(site);
        if (_holderOf(s.circuits, s.tokenId) != msg.sender) revert NotSiteHolder();
        if (to == address(0)) revert ZeroAddress();
        uint256 amount = siteBalance[site];
        if (amount == 0) revert NothingToWithdraw();
        siteBalance[site] = 0;
        emit SiteWithdrawn(site, msg.sender, to, amount);
        _pay(to, amount);
    }

    /// @notice The owner withdraws the desk's share.
    function withdrawDesk(address payable to) external onlyOwner locked {
        if (to == address(0)) revert ZeroAddress();
        uint256 amount = deskBalance;
        if (amount == 0) revert NothingToWithdraw();
        deskBalance = 0;
        emit DeskWithdrawn(to, amount);
        _pay(to, amount);
    }

    /// @notice Stop the desk for good and hand its circuit to `to`. Balances stay withdrawable.
    function retire(address to) external onlyOwner locked {
        if (retired) revert DeskRetired();
        if (to == address(0)) revert ZeroAddress();
        if (_holderOf(deskCircuits, deskTokenId) != address(this)) revert DeskNotReady();
        retired = true;
        emit DeskRetiredTo(to);
        ICircuits(deskCircuits).transferFrom(address(this), to, deskTokenId);
    }

    /// @notice Accepts only the desk's own circuit, only before retire.
    function onERC721Received(address, address, uint256 tokenId, bytes calldata) external view returns (bytes4) {
        if (msg.sender != deskCircuits || tokenId != deskTokenId || retired) revert WrongNFT();
        return this.onERC721Received.selector;
    }

    // ------------------------------------------------------------------ views

    function siteOf(bytes32 site) external view returns (Site memory) {
        return _sites[site];
    }

    function receiptOf(bytes32 site, uint256 inboxIndex) external view returns (Receipt memory) {
        return _receipts[site][inboxIndex];
    }

    /// @notice The desk circuit's container: the `from` of every desk note in a site's inbox.
    function deskContainer() public view returns (address) {
        return hub.accountOf(deskCircuits, deskTokenId);
    }

    function deskEndpoint() external view returns (bytes32) {
        return hub.endpointOf(deskContainer());
    }

    /// @notice Whether `submit` to this site would pass the desk's own checks now, with the floor and the key to
    ///         seal to (rate limit and duplicates not included). `key` is zero unless the site's key is usable.
    function accepting(bytes32 site) external view returns (bool ok, uint256 floor, bytes32 key) {
        Site storage s = _sites[site];
        floor = s.floor;
        if (s.circuits == address(0)) return (false, floor, bytes32(0));
        ITapeSendHub.KeyView memory v = hub.keyFor(s.circuits, s.tokenId);
        key = v.usable ? v.key : bytes32(0);
        ok = !retired && s.on && v.usable && _holderOf(deskCircuits, deskTokenId) == address(this)
            && _holderOf(s.circuits, s.tokenId) == s.holder;
    }

    // ------------------------------------------------------------------ internal

    function _known(bytes32 site) private view returns (Site storage s) {
        s = _sites[site];
        if (s.circuits == address(0)) revert UnknownSite();
    }

    /// @dev A genuine TapeOut processor, by the hub's rule fixed at deploy: runtime code of exactly
    ///      `circuitCodeLength` bytes whose first `circuitCodePrefixLength` bytes hash to `circuitCodePrefix` (the
    ///      trailing compiler metadata may differ), and registered with the hub's factory. Any failed read reverts.
    function _genuine(address circuits) private view returns (bool) {
        if (circuits.code.length != circuitCodeLength) return false;
        if (_codePrefixHash(circuits) != circuitCodePrefix) return false;
        return IProcessorFactory(hub.factory()).isCPU(circuits);
    }

    /// @dev keccak256 of the first `circuitCodePrefixLength` bytes of `a`'s runtime code, copied to scratch memory
    ///      past the free memory pointer (not allocated, so nothing else is overwritten).
    function _codePrefixHash(address a) private view returns (bytes32 h) {
        uint256 n = circuitCodePrefixLength;
        assembly ("memory-safe") {
            let p := mload(0x40)
            extcodecopy(a, p, 0, n)
            h := keccak256(p, n)
        }
    }

    /// @dev Current holder, or zero if the read fails (fail closed).
    function _holderOf(address circuits, uint256 tokenId) private view returns (address) {
        if (circuits == address(0)) return address(0);
        try ICircuits(circuits).ownerOf(tokenId) returns (address o) {
            return o;
        } catch {
            return address(0);
        }
    }

    function _pay(address to, uint256 amount) private {
        (bool ok,) = to.call{value: amount}("");
        if (!ok) revert TransferFailed();
    }
}
