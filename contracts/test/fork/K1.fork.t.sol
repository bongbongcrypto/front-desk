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

        string memory sealed = vm.readFile("k1/out/sealed.json");
        payload = vm.parseJsonBytes(sealed, ".payload");
        recipientKey = vm.parseJsonBytes32(sealed, ".recipientPublicKey");
        assertEq(vm.parseJsonAddress(sealed, ".hub"), address(hub), "sealed for this hub");
        assertEq(vm.parseJsonBytes32(sealed, ".ref"), ref, "sealed with this ref");
        assertEq(vm.parseJsonUint(sealed, ".chainId"), 196, "sealed for chain 196");
    }

    function test_K1_deskDeliversSealedNoteFromWalletWithoutCircuit() public {
        // both circuits are real, opened, and held by plain accounts at the fork block
        IDeWebHub.KeyView memory dk = hub.keyFor(deskCpu, deskId);
        IDeWebHub.KeyView memory sk = hub.keyFor(siteCpu, siteId);
        assertTrue(dk.opened, "desk container opened");
        assertTrue(sk.opened, "site container opened");
        address deskHolder = IERC721Full(deskCpu).ownerOf(deskId);
        address siteHolder = IERC721Full(siteCpu).ownerOf(siteId);
        assertEq(deskHolder.code.length, 0);
        assertEq(siteHolder.code.length, 0);

        // the desk, deployed with the same script the deploy workflow uses
        FrontDesk desk = new DeployDesk().deploy(makeAddr("k1-owner"), deskCpu, deskId, 2_000, POSTAGE, 60);
        vm.prank(deskHolder);
        IERC721Full(deskCpu).safeTransferFrom(deskHolder, address(desk), deskId);
        assertEq(IERC721Full(deskCpu).ownerOf(deskId), address(desk));
        address deskContainer = desk.deskContainer();
        assertEq(deskContainer, dk.container);

        // the site holder publishes a throwaway TapeSend key and switches the desk on
        vm.prank(siteHolder, siteHolder);
        hub.publishKey(siteCpu, siteId, 1, 0, recipientKey, XLAYER_CHAIN_BIT);
        sk = hub.keyFor(siteCpu, siteId);
        assertTrue(sk.usable, "site key usable");
        assertEq(sk.key, recipientKey);
        vm.prank(siteHolder);
        bytes32 site = desk.switchOn(siteCpu, siteId, POSTAGE);
        assertEq(site, sk.endpoint, "desk derives the hub's endpoint");
        assertEq(site, vm.parseJsonBytes32(vm.readFile("k1/out/sealed.json"), ".to"), "sealed to this site");
        assertEq(
            desk.deskEndpoint(), vm.parseJsonBytes32(vm.readFile("k1/out/sealed.json"), ".from"), "sealed from desk"
        );

        // a fresh wallet with no circuit cannot write to the inbox itself ...
        address visitor = makeAddr("k1-visitor");
        vm.deal(visitor, 1 ether);
        vm.prank(visitor);
        vm.expectRevert(bytes4(keccak256("NotHolder()")));
        hub.send(deskCpu, deskId, site, ref, payload);

        // ... but can through the desk
        uint256 inBefore = hub.inboxCount(site);
        uint256 outBefore = hub.outboxCount(deskContainer);
        vm.recordLogs();
        vm.prank(visitor);
        uint256 g = gasleft();
        uint256 idx = desk.submit{value: POSTAGE}(site, ref, payload);
        uint256 gasUsed = g - gasleft();
        Vm.Log[] memory logs = vm.getRecordedLogs();

        assertEq(idx, inBefore);
        assertEq(hub.inboxCount(site), inBefore + 1, "one new inbox entry");
        assertEq(hub.outboxCount(deskContainer), outBefore + 1, "one new outbox entry");
        IDeWebHub.Entry memory e = hub.inboxAt(site, idx);
        assertEq(e.from, deskContainer, "from = desk container");
        assertEq(e.blockNumber, block.number);
        bytes32 digest = keccak256(abi.encodePacked(ref, keccak256(payload)));
        assertEq(e.digest, digest, "digest = keccak(ref, keccak(payload))");
        assertEq(hub.digestOf(ref, payload), digest);

        // the payload as the hub logged it
        bytes memory logged;
        uint256 found;
        for (uint256 i = 0; i < logs.length; i++) {
            if (logs[i].emitter == address(hub) && logs[i].topics[0] == SENT_TOPIC) {
                assertEq(logs[i].topics[1], site);
                assertEq(address(uint160(uint256(logs[i].topics[2]))), deskContainer);
                assertEq(logs[i].topics[3], ref);
                (uint256 inboxIndex,, bytes memory p) = abi.decode(logs[i].data, (uint256, uint256, bytes));
                assertEq(inboxIndex, idx);
                logged = p;
                found++;
            }
        }
        assertEq(found, 1, "exactly one Sent log");
        assertEq(keccak256(logged), keccak256(payload));

        // receipt and money
        FrontDesk.Receipt memory r = desk.receiptOf(site, idx);
        assertEq(r.sender, visitor);
        assertEq(r.postage, POSTAGE);
        assertEq(r.siteShare, POSTAGE - POSTAGE * 2_000 / 10_000);
        assertEq(desk.siteBalance(site), r.siteShare);
        assertEq(desk.deskBalance(), POSTAGE - r.siteShare);
        assertEq(address(desk).balance, POSTAGE);
        vm.prank(siteHolder);
        desk.withdrawSite(site, payable(siteHolder));

        // retire hands the circuit back
        vm.prank(makeAddr("k1-owner"));
        desk.retire(deskHolder);
        assertEq(IERC721Full(deskCpu).ownerOf(deskId), deskHolder);

        console.log("K1 submit gas (execution, payload bytes):", gasUsed, payload.length);

        string memory o = "delivered";
        vm.serializeBytes(o, "payload", logged);
        vm.serializeBytes32(o, "to", site);
        vm.serializeAddress(o, "fromContainer", deskContainer);
        vm.serializeBytes32(o, "from", desk.deskEndpoint());
        vm.serializeAddress(o, "hub", address(hub));
        vm.serializeBytes32(o, "ref", ref);
        vm.serializeBytes32(o, "digest", e.digest);
        vm.serializeUint(o, "inboxIndex", idx);
        vm.serializeUint(o, "forkBlock", block.number);
        vm.serializeAddress(o, "desk", address(desk));
        string memory json = vm.serializeUint(o, "submitGas", gasUsed);
        vm.writeJson(json, "k1/out/delivered.json");
    }
}
