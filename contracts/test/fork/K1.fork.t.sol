// SPDX-License-Identifier: MIT
pragma solidity 0.8.28;

import {Test, Vm, console} from "forge-std/Test.sol";
import {FrontDesk} from "../../src/FrontDesk.sol";
import {DeployDesk} from "../../script/DeployDesk.s.sol";

interface IDeWebHub {
    struct Entry {
        address from;
        uint56 blockNumber;
        uint40 timestamp;
        bytes32 digest;
    }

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
        returns (uint256);
    function publishKey(address circuits, uint256 tokenId, uint8 suite, uint16 keyIndex, bytes32 key, uint64 chains)
        external;
    function keyFor(address circuits, uint256 tokenId) external view returns (KeyView memory);
    function inboxCount(bytes32 to) external view returns (uint256);
    function inboxAt(bytes32 to, uint256 i) external view returns (Entry memory);
    function outboxCount(address from) external view returns (uint256);
    function digestOf(bytes32 ref, bytes calldata payload) external pure returns (bytes32);
    function accountOf(address circuits, uint256 tokenId) external view returns (address);
    function endpointOf(address container) external view returns (bytes32);
    function factory() external view returns (address);
    function circuitCodeLength() external view returns (uint256);
    function circuitCodePrefixLength() external view returns (uint256);
    function circuitCodePrefix() external view returns (bytes32);
}

/// The processor factory the hub names. `cpuAt(uint256)` and `isCPU(address)` from the deployed bytecode.
interface IProcessorRegistry {
    function isCPU(address) external view returns (bool);
    function cpuAt(uint256 index) external view returns (address);
}

interface IERC721Full {
    function ownerOf(uint256) external view returns (address);
    function safeTransferFrom(address from, address to, uint256 tokenId) external;
}

/// @notice Kill check K1 (plan section 11), on a fork of X Layer mainnet:
///         a contract holding a circuit with an opened container calls the real hub's send, the entry appears in
///         the target inbox, and the payload taken from the hub's own Sent log is written out for the pinned
///         TapeKit module to open in the next CI step (k1/open.mjs).
///         Inputs: k1/config.json and k1/out/sealed.json (written by k1/seal.mjs with our browser module).
/// @dev Never skipped: on any chain other than 196 it fails.
contract K1ForkTest is Test {
    bytes32 constant IMPL_SLOT = 0x360894a13ba1a3210667c828492db98dca3e2076cc3735a920a3ca505d382bbc;
    bytes32 constant SENT_TOPIC = keccak256("Sent(bytes32,address,bytes32,uint256,uint256,bytes)");
    uint64 constant XLAYER_CHAIN_BIT = 1 << 2; // TapeSend canonical chain list: index 2 = X Layer
    uint256 constant POSTAGE = 0.0005 ether;

    IDeWebHub hub;
    address deskCpu;
    uint256 deskId;
    address siteCpu;
    uint256 siteId;
    bytes32 ref;
    bytes payload;
    bytes32 recipientKey;
    address claimedVisitor;
    DeployDesk deployer;

    function setUp() public {
        require(block.chainid == 196, "K1 must run on a fork of X Layer mainnet (chain 196)");
        string memory cfg = vm.readFile("k1/config.json");
        hub = IDeWebHub(vm.parseJsonAddress(cfg, ".hub"));
        assertEq(
            address(uint160(uint256(vm.load(address(hub), IMPL_SLOT)))),
            vm.parseJsonAddress(cfg, ".hubImplementation"),
            "hub implementation is the one the build was checked against"
        );
        deskCpu = vm.parseJsonAddress(cfg, ".desk.circuits");
        deskId = vm.parseJsonUint(cfg, ".desk.tokenId");
        siteCpu = vm.parseJsonAddress(cfg, ".site.circuits");
        siteId = vm.parseJsonUint(cfg, ".site.tokenId");
        ref = vm.parseJsonBytes32(cfg, ".ref");
        assertEq(hub.accountOf(deskCpu, deskId), vm.parseJsonAddress(cfg, ".desk.container"));
        assertEq(hub.accountOf(siteCpu, siteId), vm.parseJsonAddress(cfg, ".site.container"));

        string memory sj = vm.readFile("k1/out/sealed.json");
        payload = vm.parseJsonBytes(sj, ".payload");
        recipientKey = vm.parseJsonBytes32(sj, ".recipientPublicKey");
        assertEq(vm.parseJsonAddress(sj, ".hub"), address(hub), "sealed for this hub");
        assertEq(vm.parseJsonBytes32(sj, ".ref"), ref, "sealed with this ref");
        assertEq(vm.parseJsonUint(sj, ".chainId"), 196, "sealed for chain 196");
        claimedVisitor = vm.parseJsonAddress(sj, ".visitor");
        assertEq(claimedVisitor, vm.parseJsonAddress(cfg, ".visitor"));
        deployer = new DeployDesk();
        assertEq(deployer.HUB_IMPLEMENTATION(), vm.parseJsonAddress(cfg, ".hubImplementation"), "deploy pin = K1 pin");
        // the processor code rule pinned in the deploy script is the hub's own, at this block
        assertEq(hub.circuitCodeLength(), deployer.CIRCUIT_CODE_LENGTH(), "pinned code length = hub");
        assertEq(hub.circuitCodePrefixLength(), deployer.CIRCUIT_CODE_PREFIX_LENGTH(), "pinned prefix length = hub");
        assertEq(hub.circuitCodePrefix(), deployer.CIRCUIT_CODE_PREFIX(), "pinned prefix hash = hub");
    }

    // state shared by the steps below (kept in storage to stay within the stack limit)
    FrontDesk desk;
    address deskHolder;
    address siteHolder;
    address deskContainer;
    address visitor;
    bytes32 site;
    uint256 idx;
    uint256 gasUsed;
    bytes32 digest;
    bytes logged;

    function test_K1_deskDeliversSealedNoteFromWalletWithoutCircuit() public {
        _checkCircuits();
        _deployDeskAndHandOverCircuit();
        _publishSiteKeyAndSwitchOn();
        _walletWithoutCircuitIsRefusedByHub();
        _deliverThroughDesk();
        _checkSentLog();
        _copyAndStaleKeyAreRefused();
        _checkReceiptAndMoney();
        _writeDelivery();
    }

    function _checkCircuits() internal {
        // both circuits are real, opened, and held by plain accounts at the fork block
        assertTrue(hub.keyFor(deskCpu, deskId).opened, "desk container opened");
        assertTrue(hub.keyFor(siteCpu, siteId).opened, "site container opened");
        deskHolder = IERC721Full(deskCpu).ownerOf(deskId);
        siteHolder = IERC721Full(siteCpu).ownerOf(siteId);
        assertEq(deskHolder.code.length, 0);
        assertEq(siteHolder.code.length, 0);
    }

    function _deployDeskAndHandOverCircuit() internal {
        // the deploy script's checks against the real hub, then the desk deployed with the same script
        assertEq(deployer.check(makeAddr("k1-owner"), deskCpu, deskId), deskHolder, "check returns the holder");
        _deployChecksRefuse();
        desk = deployer.deploy(makeAddr("k1-owner"), deskCpu, deskId, 2_000, POSTAGE, 60);
        assertEq(desk.circuitCodeLength(), hub.circuitCodeLength());
        assertEq(desk.circuitCodePrefixLength(), hub.circuitCodePrefixLength());
        assertEq(desk.circuitCodePrefix(), hub.circuitCodePrefix());
        vm.prank(deskHolder);
        IERC721Full(deskCpu).safeTransferFrom(deskHolder, address(desk), deskId);
        assertEq(IERC721Full(deskCpu).ownerOf(deskId), address(desk));
        deskContainer = desk.deskContainer();
        assertEq(deskContainer, hub.keyFor(deskCpu, deskId).container);
    }

    function _publishSiteKeyAndSwitchOn() internal {
        // the site holder publishes a throwaway TapeSend key and switches the desk on
        vm.prank(siteHolder, siteHolder);
        hub.publishKey(siteCpu, siteId, 1, 0, recipientKey, XLAYER_CHAIN_BIT);
        IDeWebHub.KeyView memory sk = hub.keyFor(siteCpu, siteId);
        assertTrue(sk.usable, "site key usable");
        assertEq(sk.key, recipientKey);
        vm.prank(siteHolder);
        site = desk.switchOn(siteCpu, siteId, POSTAGE);
        assertEq(site, sk.endpoint, "desk derives the hub's endpoint");
        string memory sj = vm.readFile("k1/out/sealed.json");
        assertEq(site, vm.parseJsonBytes32(sj, ".to"), "sealed to this site");
        assertEq(desk.deskEndpoint(), vm.parseJsonBytes32(sj, ".from"), "sealed from the desk container");
    }

    /// DeployDesk.check refuses each missing prerequisite with its reason (the success case is the line before).
    function _deployChecksRefuse() internal {
        vm.expectRevert(bytes("desk owner is zero"));
        deployer.check(address(0), deskCpu, deskId);
        vm.expectRevert(bytes("desk circuit token does not exist"));
        deployer.check(makeAddr("k1-owner"), deskCpu, type(uint64).max);
        bytes32 impl = vm.load(address(hub), IMPL_SLOT);
        vm.store(address(hub), IMPL_SLOT, bytes32(uint256(uint160(makeAddr("other-implementation")))));
        vm.expectRevert(bytes("hub implementation is not the one this build was checked against"));
        deployer.check(makeAddr("k1-owner"), deskCpu, deskId);
        vm.store(address(hub), IMPL_SLOT, impl);
        vm.mockCall(address(hub), abi.encodeCall(IDeWebHub.circuitCodePrefix, ()), abi.encode(bytes32(uint256(1))));
        vm.expectRevert(bytes("hub processor code rule is not the one this build was checked against"));
        deployer.check(makeAddr("k1-owner"), deskCpu, deskId);
        vm.clearMockedCalls();
    }

    function _walletWithoutCircuitIsRefusedByHub() internal {
        // the paying wallet is the visitor claimed inside the sealed text; it has no code and holds no circuit
        visitor = claimedVisitor;
        assertEq(visitor.code.length, 0, "visitor is a plain account");
        vm.deal(visitor, 1 ether);
        vm.prank(visitor);
        vm.expectRevert(bytes4(keccak256("NotHolder()")));
        hub.send(deskCpu, deskId, site, ref, payload);
    }

    function _deliverThroughDesk() internal {
        uint256 inBefore = hub.inboxCount(site);
        uint256 outBefore = hub.outboxCount(deskContainer);
        vm.recordLogs();
        vm.prank(visitor);
        uint256 g = gasleft();
        idx = desk.submit{value: POSTAGE}(site, ref, payload, recipientKey);
        gasUsed = g - gasleft();
        // checked first: the K1 removal test (ci/k1-removal.sh) expects this message when hub.send is taken out
        assertEq(hub.inboxCount(site), inBefore + 1, "one new inbox entry");
        assertEq(idx, inBefore, "inbox index = entries before");
        assertEq(hub.outboxCount(deskContainer), outBefore + 1, "one new outbox entry");
        IDeWebHub.Entry memory e = hub.inboxAt(site, idx);
        assertEq(e.from, deskContainer, "from = desk container");
        assertEq(uint256(e.blockNumber), block.number);
        digest = keccak256(abi.encodePacked(ref, keccak256(payload)));
        assertEq(e.digest, digest, "digest = keccak(ref, keccak(payload))");
        assertEq(hub.digestOf(ref, payload), digest);
    }

    function _checkSentLog() internal {
        Vm.Log[] memory logs = vm.getRecordedLogs();
        uint256 found;
        for (uint256 i = 0; i < logs.length; i++) {
            if (logs[i].emitter != address(hub) || logs[i].topics[0] != SENT_TOPIC) continue;
            assertEq(logs[i].topics[1], site);
            assertEq(address(uint160(uint256(logs[i].topics[2]))), deskContainer);
            assertEq(logs[i].topics[3], ref);
            (uint256 inboxIndex,, bytes memory p) = abi.decode(logs[i].data, (uint256, uint256, bytes));
            assertEq(inboxIndex, idx);
            logged = p;
            found++;
        }
        assertEq(found, 1, "exactly one Sent log");
        assertEq(keccak256(logged), keccak256(payload));
    }

    /// On the real hub: a copy of the delivered note is refused whoever pays, and so is a note sealed to a key the
    /// site no longer uses. Neither reaches the inbox or charges anything.
    function _copyAndStaleKeyAreRefused() internal {
        uint256 inbox = hub.inboxCount(site);
        address replayer = makeAddr("k1-replayer");
        vm.deal(replayer, 1 ether);
        vm.prank(replayer);
        vm.expectRevert(FrontDesk.DuplicateNote.selector);
        desk.submit{value: POSTAGE}(site, ref, payload, recipientKey);

        bytes32 newKey = keccak256("front-desk/k1/rotated-site-key");
        vm.prank(siteHolder, siteHolder);
        hub.publishKey(siteCpu, siteId, 1, 1, newKey, XLAYER_CHAIN_BIT);
        vm.prank(replayer);
        vm.expectRevert(FrontDesk.SiteKeyChanged.selector);
        desk.submit{value: POSTAGE}(site, ref, bytes.concat(payload, hex"00"), recipientKey);
        (bool ok,, bytes32 key) = desk.accepting(site);
        assertTrue(ok);
        assertEq(key, newKey, "the page would now seal to the new key");
        assertEq(hub.inboxCount(site), inbox, "nothing delivered");
        assertEq(replayer.balance, 1 ether, "nothing charged");
    }

    function _checkReceiptAndMoney() internal {
        FrontDesk.Receipt memory r = desk.receiptOf(site, idx);
        assertEq(r.sender, visitor);
        assertEq(r.sender, claimedVisitor, "receipt payer = visitor claimed in the sealed text");
        assertEq(uint256(r.postage), POSTAGE);
        assertEq(uint256(r.siteShare), POSTAGE - POSTAGE * 2_000 / 10_000);
        assertEq(desk.siteBalance(site), r.siteShare);
        assertEq(desk.deskBalance(), POSTAGE - r.siteShare);
        assertEq(address(desk).balance, POSTAGE);
        uint256 before = siteHolder.balance;
        vm.prank(siteHolder);
        desk.withdrawSite(site, payable(siteHolder));
        assertEq(siteHolder.balance, before + r.siteShare);
        // retire hands the circuit back
        vm.prank(makeAddr("k1-owner"));
        desk.retire(deskHolder);
        assertEq(IERC721Full(deskCpu).ownerOf(deskId), deskHolder);
    }

    function _writeDelivery() internal {
        console.log("K1 submit gas (execution), payload bytes:", gasUsed, payload.length);
        string memory o = "delivered";
        vm.serializeBytes(o, "payload", logged);
        vm.serializeBytes32(o, "to", site);
        vm.serializeAddress(o, "fromContainer", deskContainer);
        vm.serializeBytes32(o, "from", desk.deskEndpoint());
        vm.serializeAddress(o, "hub", address(hub));
        vm.serializeBytes32(o, "ref", ref);
        vm.serializeBytes32(o, "digest", digest);
        vm.serializeUint(o, "inboxIndex", idx);
        vm.serializeAddress(o, "payer", desk.receiptOf(site, idx).sender);
        vm.serializeUint(o, "forkBlock", block.number);
        vm.serializeAddress(o, "desk", address(desk));
        string memory json = vm.serializeUint(o, "submitGas", gasUsed);
        vm.writeJson(json, "k1/out/delivered.json");
    }

    /// The hub's processor rule on the real chain: processor #409 has other compiler metadata (another full code
    /// hash) than the K1 processors and is genuine; the same code with one prefix byte changed, or one byte longer,
    /// is not, while a changed metadata byte still is. The factory keys by address, so `isCPU` stays true throughout
    /// and only the code rule decides.
    function test_K1_processorRuleAcceptsMetadataVariantOnly() public {
        string memory cfg = vm.readFile("k1/config.json");
        address v = vm.parseJsonAddress(cfg, ".variant.circuits");
        IProcessorRegistry reg = IProcessorRegistry(hub.factory());
        assertEq(reg.cpuAt(vm.parseJsonUint(cfg, ".variant.index")), v, "factory lists the variant at its index");
        assertTrue(reg.isCPU(v));
        assertTrue(v.codehash != deskCpu.codehash, "variant has another full code hash");
        bytes memory code = v.code;
        uint256 plen = hub.circuitCodePrefixLength();
        assertEq(code.length, hub.circuitCodeLength());
        assertEq(_prefixHash(code, plen), hub.circuitCodePrefix(), "variant prefix = hub prefix");
        assertEq(_prefixHash(deskCpu.code, plen), hub.circuitCodePrefix(), "desk processor prefix = hub prefix");
        assertEq(_prefixHash(siteCpu.code, plen), hub.circuitCodePrefix(), "site processor prefix = hub prefix");

        address op = makeAddr("k1-owner");
        assertEq(deployer.deploy(op, v, 1, 2_000, POSTAGE, 60).deskCircuits(), v, "variant accepted");

        bytes memory changed = bytes.concat(code);
        changed[plen] = bytes1(uint8(changed[plen]) ^ 0x01); // first metadata byte
        vm.etch(v, changed);
        assertEq(deployer.deploy(op, v, 1, 2_000, POSTAGE, 60).deskCircuits(), v, "metadata change accepted");

        changed = bytes.concat(code);
        changed[plen - 1] = bytes1(uint8(changed[plen - 1]) ^ 0x01); // last prefix byte
        vm.etch(v, changed);
        _refusedNotCPU(op, v, "last prefix byte changed");

        vm.etch(v, bytes.concat(code, hex"00"));
        _refusedNotCPU(op, v, "one byte longer");
        vm.etch(v, code);
    }

    /// A deploy with circuit `c` must revert with NotCPU (try/catch: several vm.expectRevert in one test proved
    /// unreliable around contract creation in the unit tests).
    function _refusedNotCPU(address op, address c, string memory why) internal {
        try deployer.deploy(op, c, 1, 2_000, POSTAGE, 60) returns (FrontDesk d) {
            revert(string.concat("deploy not refused (", why, "): ", vm.toString(address(d))));
        } catch (bytes memory err) {
            assertEq(err, abi.encodeWithSelector(FrontDesk.NotCPU.selector), why);
        }
    }

    function _prefixHash(bytes memory code, uint256 n) internal pure returns (bytes32 h) {
        require(n <= code.length, "prefix longer than code");
        assembly ("memory-safe") {
            h := keccak256(add(code, 0x20), n)
        }
    }
}
