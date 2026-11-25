// SPDX-License-Identifier: MIT
pragma solidity 0.8.28;

import {Test} from "forge-std/Test.sol";
import {FrontDesk} from "../src/FrontDesk.sol";
import {MockCircuits, MockFactory, MockHub} from "./Mocks.sol";

/// @dev Drives random sequences of key publishing, switching, submitting (fresh notes and copies), sales,
///      withdrawals and retire against one desk with three sites. It does not ask the desk whether a call should
///      pass: it keeps its own model of the rules (SPEC.md) and counts every call whose outcome differs from it.
contract DeskHandler is Test {
    uint256 constant BPS = 3_333;
    uint256 constant INTERVAL = 30;

    FrontDesk public desk;
    MockHub public hub;
    MockCircuits public siteCpu;
    address public owner;
    bytes32[3] public sites;
    address[4] public senders;

    // model of the desk and the hub
    address[3] public switchedBy;
    address[3] public keyHolder;
    bool[3] public on;
    uint256[3] public floorOf;
    bool public retired;
    mapping(address => uint256) public lastAt;
    mapping(uint256 => bytes[]) internal sent;

    // money model
    uint256[3] public credited;
    uint256[3] public withdrawnSite;
    uint256 public deskCredited;
    uint256 public deskWithdrawn;
    uint256 public received;
    uint256 public paidOut;

    uint256 public delivered;
    uint256 public refusedAsExpected;
    uint256 public mismatches;
    uint256 public nonce;

    constructor(
        FrontDesk desk_,
        MockHub hub_,
        MockCircuits siteCpu_,
        address owner_,
        bytes32[3] memory sites_,
        address[3] memory holders_,
        uint256[3] memory floors_
    ) {
        desk = desk_;
        hub = hub_;
        siteCpu = siteCpu_;
        owner = owner_;
        sites = sites_;
        for (uint256 i = 0; i < 3; i++) {
            switchedBy[i] = holders_[i];
            keyHolder[i] = holders_[i];
            on[i] = true;
            floorOf[i] = floors_[i];
        }
        for (uint256 i = 0; i < 4; i++) senders[i] = makeAddr(string(abi.encodePacked("sender", i)));
    }

    function keyOf(address holder) public pure returns (bytes32) {
        return keccak256(abi.encode("key", holder));
    }

    function _check(bool expected, bool happened) internal {
        if (expected != happened) mismatches += 1;
        if (!expected && !happened) refusedAsExpected += 1;
    }

    function submit(uint256 senderSeed, uint256 siteSeed, uint256 wait, uint256 extra, uint256 copySeed) external {
        vm.warp(block.timestamp + bound(wait, 0, 90));
        address s = senders[senderSeed % 4];
        uint256 i = siteSeed % 3;
        address current = siteCpu.ownerOf(i + 1);
        bool copy = copySeed % 4 == 0 && sent[i].length > 0;
        bytes memory payload = copy ? sent[i][copySeed % sent[i].length] : abi.encodePacked(hex"545302", ++nonce);
        uint256 postage = floorOf[i] + bound(extra, 0, 1e15);
        bool rateOk = lastAt[s] == 0 || block.timestamp >= lastAt[s] + INTERVAL;
        bool expected =
            !retired && on[i] && current == switchedBy[i] && keyHolder[i] == current && rateOk && !copy;

        vm.deal(s, postage);
        vm.prank(s);
        try desk.submit{value: postage}(sites[i], bytes32(0), payload, keyOf(switchedBy[i])) {
            _check(expected, true);
            uint256 deskShare = postage * BPS / 10_000;
            credited[i] += postage - deskShare;
            deskCredited += deskShare;
            received += postage;
            delivered += 1;
            lastAt[s] = block.timestamp;
            sent[i].push(payload);
        } catch {
            _check(expected, false);
        }
    }

    function publishKey(uint256 siteSeed) external {
        uint256 i = siteSeed % 3;
        address h = siteCpu.ownerOf(i + 1);
        vm.prank(h);
        hub.publishKey(address(siteCpu), i + 1, keyOf(h));
        keyHolder[i] = h;
    }

    function switchOn(uint256 siteSeed, uint256 floor) external {
        uint256 i = siteSeed % 3;
        floor = bound(floor, desk.minPostage(), 1e15);
        address h = siteCpu.ownerOf(i + 1);
        bool expected = !retired && keyHolder[i] == h;
        vm.prank(h);
        try desk.switchOn(address(siteCpu), i + 1, floor) {
            _check(expected, true);
            switchedBy[i] = h;
            on[i] = true;
            floorOf[i] = floor;
        } catch {
            _check(expected, false);
        }
    }

    function switchOff(uint256 siteSeed) external {
        uint256 i = siteSeed % 3;
        address h = siteCpu.ownerOf(i + 1);
        vm.prank(h);
        try desk.switchOff(sites[i]) {
            _check(true, true);
            on[i] = false;
        } catch {
            _check(true, false);
        }
    }

    function sell(uint256 siteSeed, uint256 buyerSeed) external {
        uint256 i = siteSeed % 3;
        address from = siteCpu.ownerOf(i + 1);
        address to = makeAddr(string(abi.encodePacked("buyer", buyerSeed % 5)));
        vm.prank(from);
        siteCpu.transferFrom(from, to, i + 1);
    }

    function withdrawSite(uint256 siteSeed) external {
        uint256 i = siteSeed % 3;
        address h = siteCpu.ownerOf(i + 1);
        uint256 owed = credited[i] - withdrawnSite[i];
        uint256 before = h.balance;
        vm.prank(h);
        try desk.withdrawSite(sites[i], payable(h)) {
            _check(owed > 0, true);
            if (h.balance - before != owed) mismatches += 1;
            withdrawnSite[i] += owed;
            paidOut += owed;
        } catch {
            _check(owed > 0, false);
        }
    }

    function withdrawDesk() external {
        uint256 owed = deskCredited - deskWithdrawn;
        uint256 before = owner.balance;
        vm.prank(owner);
        try desk.withdrawDesk(payable(owner)) {
            _check(owed > 0, true);
            if (owner.balance - before != owed) mismatches += 1;
            deskWithdrawn += owed;
            paidOut += owed;
        } catch {
            _check(owed > 0, false);
        }
    }

    /// Rare: retire is final, so most runs keep the desk open for a while.
    function retire(uint256 seed) external {
        if (seed % 40 != 0) return;
        vm.prank(owner);
        try desk.retire(owner) {
            _check(!retired, true);
            retired = true;
        } catch {
            _check(!retired, false);
        }
    }
}

contract FrontDeskInvariantTest is Test {
    FrontDesk desk;
    MockHub hub;
    DeskHandler handler;
    bytes32[3] sites;

    function setUp() public {
        vm.warp(1_800_000_000);
        MockFactory factory = new MockFactory();
        MockCircuits deskCpu = new MockCircuits();
        MockCircuits siteCpu = new MockCircuits();
        // processor code: MockCircuits runtime code, then a trailer that stands in for the compiler metadata
        bytes memory base = type(MockCircuits).runtimeCode;
        bytes memory trailer = hex"a2646970667358221220aabbccddeeff0011";
        vm.etch(address(deskCpu), bytes.concat(base, trailer));
        vm.etch(address(siteCpu), bytes.concat(base, trailer));
        factory.register(address(deskCpu));
        factory.register(address(siteCpu));
        hub = new MockHub(address(factory), base.length + trailer.length, base.length, keccak256(base));
        address owner = makeAddr("owner");
        desk = new FrontDesk(
            address(hub),
            owner,
            address(deskCpu),
            1,
            3_333,
            1e14,
            30,
            base.length + trailer.length,
            base.length,
            keccak256(base)
        );
        deskCpu.mint(owner, 1);
        hub.setOpened(hub.accountOf(address(deskCpu), 1), true);
        vm.prank(owner);
        deskCpu.safeTransferFrom(owner, address(desk), 1);
        address[3] memory holders;
        uint256[3] memory floors;
        for (uint256 i = 0; i < 3; i++) {
            holders[i] = makeAddr(string(abi.encodePacked("holder", i)));
            floors[i] = 1e14 + i * 7;
            siteCpu.mint(holders[i], i + 1);
            hub.setOpened(hub.accountOf(address(siteCpu), i + 1), true);
            vm.prank(holders[i]);
            hub.publishKey(address(siteCpu), i + 1, keccak256(abi.encode("key", holders[i])));
            vm.prank(holders[i]);
            sites[i] = desk.switchOn(address(siteCpu), i + 1, floors[i]);
        }
        handler = new DeskHandler(desk, hub, siteCpu, owner, sites, holders, floors);
        handler.submit(0, 0, 0, 0, 1); // at least one delivery in every run
        require(handler.delivered() == 1, "setup delivery");
        targetContract(address(handler));
    }

    /// Every call came out as the model of SPEC.md says.
    function invariant_outcomesMatchModel() public view {
        assertEq(handler.mismatches(), 0);
    }

    /// The desk holds exactly what it owes.
    function invariant_balanceEqualsOwed() public view {
        uint256 owed = desk.deskBalance();
        for (uint256 i = 0; i < 3; i++) owed += desk.siteBalance(sites[i]);
        assertEq(address(desk).balance, owed);
    }

    /// Each site's and the desk's balance equal what the model credited minus what was paid out.
    function invariant_balancesMatchModel() public view {
        for (uint256 i = 0; i < 3; i++) {
            assertEq(desk.siteBalance(sites[i]), handler.credited(i) - handler.withdrawnSite(i));
        }
        assertEq(desk.deskBalance(), handler.deskCredited() - handler.deskWithdrawn());
    }

    /// Every successful submit is one entry in the hub's inboxes (counted by the hub, not by the desk).
    function invariant_deliveriesInHubInboxes() public view {
        assertGt(handler.received(), 0);
        uint256 inHub;
        for (uint256 i = 0; i < 3; i++) inHub += hub.inboxCount(sites[i]);
        assertEq(inHub, handler.delivered());
        assertEq(desk.deliveries(), handler.delivered());
    }

    /// Everything received is either still owed or paid out once.
    function invariant_conservation() public view {
        assertEq(handler.received(), handler.paidOut() + address(desk).balance);
    }
}
