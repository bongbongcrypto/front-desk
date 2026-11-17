// SPDX-License-Identifier: MIT
pragma solidity 0.8.28;

import {Test} from "forge-std/Test.sol";
import {FrontDesk} from "../src/FrontDesk.sol";
import {MockCircuits, MockFactory, MockHub} from "./Mocks.sol";

/// @dev Drives random sequences of switch, submit, sale and withdrawal against one desk with three sites.
contract DeskHandler is Test {
    FrontDesk public desk;
    MockHub public hub;
    MockCircuits public siteCpu;
    address public owner;
    bytes32[3] public sites;
    address[3] public holders;
    address[4] public senders;

    uint256 public received;
    uint256 public paidOut;

    constructor(
        FrontDesk desk_,
        MockHub hub_,
        MockCircuits siteCpu_,
        address owner_,
        bytes32[3] memory sites_,
        address[3] memory holders_
    ) {
        desk = desk_;
        hub = hub_;
        siteCpu = siteCpu_;
        owner = owner_;
        sites = sites_;
        holders = holders_;
        for (uint256 i = 0; i < 4; i++) senders[i] = makeAddr(string(abi.encodePacked("sender", i)));
    }

    uint256 public delivered;
    uint256 public nonce;

    function submit(uint256 senderSeed, uint256 siteSeed, uint256 wait, uint256 extra) external {
        vm.warp(block.timestamp + bound(wait, 0, 120));
        address s = senders[senderSeed % 4];
        bytes32 site = sites[siteSeed % 3];
        (bool ok, uint256 floor, bytes32 key) = desk.accepting(site);
        if (!ok) return;
        uint256 postage = floor + bound(extra, 0, 1e15);
        vm.deal(s, postage);
        vm.prank(s);
        try desk.submit{value: postage}(site, bytes32(0), abi.encodePacked(hex"545302", ++nonce), key) {
            received += postage;
            delivered += 1;
        } catch {}
    }

    function repost(uint256 siteSeed, uint256 postage) external {
        uint256 i = siteSeed % 3;
        postage = bound(postage, desk.minPostage(), 1 ether);
        address h = siteCpu.ownerOf(i + 1);
        vm.prank(h);
        hub.publishKey(address(siteCpu), i + 1, keccak256(abi.encode("key", h)));
        vm.prank(h);
        desk.switchOn(address(siteCpu), i + 1, postage);
        holders[i] = siteCpu.ownerOf(i + 1);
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
        uint256 amount = desk.siteBalance(sites[i]);
        if (amount == 0) return;
        vm.prank(h);
        desk.withdrawSite(sites[i], payable(h));
        paidOut += amount;
    }

    function withdrawDesk() external {
        uint256 amount = desk.deskBalance();
        if (amount == 0) return;
        vm.prank(owner);
        desk.withdrawDesk(payable(owner));
        paidOut += amount;
    }
}

contract FrontDeskInvariantTest is Test {
    FrontDesk desk;
    DeskHandler handler;
    bytes32[3] sites;

    function setUp() public {
        vm.warp(1_800_000_000);
        MockFactory factory = new MockFactory();
        MockCircuits deskCpu = new MockCircuits();
        MockCircuits siteCpu = new MockCircuits();
        factory.register(address(deskCpu));
        factory.register(address(siteCpu));
        MockHub hub = new MockHub(address(factory), address(deskCpu).codehash);
        address owner = makeAddr("owner");
        desk = new FrontDesk(address(hub), owner, address(deskCpu), 1, 3_333, 1e14, 30);
        deskCpu.mint(owner, 1);
        hub.setOpened(hub.accountOf(address(deskCpu), 1), true);
        vm.prank(owner);
        deskCpu.safeTransferFrom(owner, address(desk), 1);
        address[3] memory holders;
        for (uint256 i = 0; i < 3; i++) {
            holders[i] = makeAddr(string(abi.encodePacked("holder", i)));
            siteCpu.mint(holders[i], i + 1);
            hub.setOpened(hub.accountOf(address(siteCpu), i + 1), true);
            vm.prank(holders[i]);
            hub.publishKey(address(siteCpu), i + 1, keccak256(abi.encode("key", holders[i])));
            vm.prank(holders[i]);
            sites[i] = desk.switchOn(address(siteCpu), i + 1, 1e14 + i * 7);
        }
        handler = new DeskHandler(desk, hub, siteCpu, owner, sites, holders);
        handler.submit(0, 0, 0, 0); // at least one delivery in every run
        require(handler.delivered() == 1, "setup delivery");
        targetContract(address(handler));
    }

    /// The desk holds exactly what it owes.
    function invariant_balanceEqualsOwed() public view {
        uint256 owed = desk.deskBalance();
        for (uint256 i = 0; i < 3; i++) owed += desk.siteBalance(sites[i]);
        assertEq(address(desk).balance, owed);
    }

    /// Every successful submit is one delivery, and the suite really delivers.
    function invariant_deliveriesCounted() public view {
        assertGt(handler.received(), 0);
        assertEq(desk.deliveries(), handler.delivered());
    }

    /// Everything received is either still owed or paid out once.
    function invariant_conservation() public view {
        assertEq(handler.received(), handler.paidOut() + address(desk).balance);
    }
}
