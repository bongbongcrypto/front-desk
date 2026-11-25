// SPDX-License-Identifier: MIT
pragma solidity 0.8.28;

import {Test} from "forge-std/Test.sol";
import {FrontDesk} from "../src/FrontDesk.sol";
import {MockCircuits, MockFactory, MockHub, MockHubWithoutCodeRule, Reenterer, Refuser} from "./Mocks.sol";

contract DeskBase is Test {
    uint256 constant MIN = 0.0005 ether;
    uint256 constant BPS = 2_000;
    uint256 constant INTERVAL = 60;
    uint256 constant DESK_ID = 1;
    uint256 constant SITE_ID = 7;

    MockFactory factory;
    MockCircuits deskCpu;
    MockCircuits siteCpu;
    MockHub hub;
    FrontDesk desk;

    address owner = makeAddr("owner");
    address siteHolder = makeAddr("siteHolder");
    address alice = makeAddr("alice");
    address bob = makeAddr("bob");
    bytes32 site;

    bytes constant NOTE = hex"5453020100112233";
    /// Stands in for the compiler metadata at the end of a processor's code: outside the hashed prefix.
    bytes constant TRAILER = hex"a2646970667358221220aabbccddeeff0011";
    /// The processor code rule of the mock hub: code = MockCircuits runtime code, then a trailer of TRAILER's length.
    uint256 CODE_LEN;
    uint256 PREFIX_LEN;
    bytes32 PREFIX_HASH;
    bytes32 constant SITE_KEY = bytes32(uint256(0x5173));
    uint256 private _nonce;

    /// A fresh payload on every call, so that no two test notes have the same digest.
    function _note() internal returns (bytes memory) {
        return abi.encodePacked(NOTE, ++_nonce);
    }

    /// A circuits contract with processor code: MockCircuits runtime code followed by `trailer`.
    function _processor(bytes memory trailer) internal returns (MockCircuits c) {
        c = new MockCircuits();
        vm.etch(address(c), bytes.concat(type(MockCircuits).runtimeCode, trailer));
    }

    function _newDesk(uint256 tokenId, uint256 bps, uint256 min, uint256 interval) internal returns (FrontDesk) {
        return new FrontDesk(
            address(hub), owner, address(deskCpu), tokenId, bps, min, interval, CODE_LEN, PREFIX_LEN, PREFIX_HASH
        );
    }

    function setUp() public virtual {
        vm.warp(1_800_000_000);
        bytes memory base = type(MockCircuits).runtimeCode;
        PREFIX_LEN = base.length;
        CODE_LEN = base.length + TRAILER.length;
        PREFIX_HASH = keccak256(base);
        factory = new MockFactory();
        deskCpu = _processor(TRAILER);
        siteCpu = _processor(TRAILER);
        factory.register(address(deskCpu));
        factory.register(address(siteCpu));
        hub = new MockHub(address(factory), CODE_LEN, PREFIX_LEN, PREFIX_HASH);

        desk = _newDesk(DESK_ID, BPS, MIN, INTERVAL);

        deskCpu.mint(owner, DESK_ID);
        hub.setOpened(hub.accountOf(address(deskCpu), DESK_ID), true);
        vm.prank(owner);
        deskCpu.safeTransferFrom(owner, address(desk), DESK_ID);

        siteCpu.mint(siteHolder, SITE_ID);
        hub.setOpened(hub.accountOf(address(siteCpu), SITE_ID), true);
        vm.prank(siteHolder);
        hub.publishKey(address(siteCpu), SITE_ID, SITE_KEY);
        vm.prank(siteHolder);
        site = desk.switchOn(address(siteCpu), SITE_ID, MIN);

        vm.deal(alice, 10 ether);
        vm.deal(bob, 10 ether);
    }

    function _submit(address from) internal returns (uint256) {
        vm.prank(from);
        return desk.submit{value: MIN}(site, bytes32(0), _note(), SITE_KEY);
    }
}

contract FrontDeskConstructorTest is DeskBase {
    function _deploy(address h, address o, address c, uint256 bps, uint256 min, uint256 interval)
        internal
        returns (FrontDesk)
    {
        return new FrontDesk(h, o, c, DESK_ID, bps, min, interval, CODE_LEN, PREFIX_LEN, PREFIX_HASH);
    }

    function test_constructor_acceptsLimits() public {
        FrontDesk d = _deploy(address(hub), owner, address(deskCpu), 5_000, 1 ether, 1 days);
        assertEq(d.deskShareBps(), 5_000);
        assertEq(d.minPostage(), 1 ether);
        assertEq(d.rateInterval(), 1 days);
        assertEq(d.owner(), owner);
        assertEq(address(d.hub()), address(hub));
        assertEq(d.circuitCodeLength(), CODE_LEN);
        assertEq(d.circuitCodePrefixLength(), PREFIX_LEN);
        assertEq(d.circuitCodePrefix(), PREFIX_HASH);
        FrontDesk d2 = _deploy(address(hub), owner, address(deskCpu), 0, 1, 0);
        assertEq(d2.deskShareBps(), 0);
    }

    /// The revert data of a deploy that must fail; a deploy that succeeds fails the test. try/catch rather than
    /// vm.expectRevert: in the removal test a second vm.expectRevert on a CREATE in one test did not bite, neither on
    /// a wrong error nor on a deploy that succeeded.
    function _refusal(address h, address o, address c, uint256 bps, uint256 min, uint256 interval)
        internal
        returns (bytes memory)
    {
        try new FrontDesk(h, o, c, DESK_ID, bps, min, interval, CODE_LEN, PREFIX_LEN, PREFIX_HASH) returns (
            FrontDesk d
        ) {
            revert(string.concat("deploy not refused: ", vm.toString(address(d))));
        } catch (bytes memory err) {
            return err;
        }
    }

    function test_constructor_refusesZeroAddresses() public {
        bytes memory want = abi.encodeWithSelector(FrontDesk.ZeroAddress.selector);
        assertEq(_refusal(address(0), owner, address(deskCpu), BPS, MIN, INTERVAL), want, "hub");
        assertEq(_refusal(address(hub), address(0), address(deskCpu), BPS, MIN, INTERVAL), want, "owner");
        assertEq(_refusal(address(hub), owner, address(0), BPS, MIN, INTERVAL), want, "circuits");
    }

    function test_constructor_refusesHubWithoutCode() public {
        assertEq(
            _refusal(makeAddr("eoa"), owner, address(deskCpu), BPS, MIN, INTERVAL),
            abi.encodeWithSelector(FrontDesk.NotAContract.selector)
        );
    }

    function test_constructor_refusesShareAboveCap() public {
        assertEq(
            _refusal(address(hub), owner, address(deskCpu), 5_001, MIN, INTERVAL),
            abi.encodeWithSelector(FrontDesk.ShareTooHigh.selector, 5_001, 5_000)
        );
    }

    function test_constructor_refusesBadMinimum() public {
        assertEq(
            _refusal(address(hub), owner, address(deskCpu), BPS, 0, INTERVAL),
            abi.encodeWithSelector(FrontDesk.BadMinPostage.selector, 0),
            "zero"
        );
        assertEq(
            _refusal(address(hub), owner, address(deskCpu), BPS, 1 ether + 1, INTERVAL),
            abi.encodeWithSelector(FrontDesk.BadMinPostage.selector, 1 ether + 1),
            "above cap"
        );
    }

    function test_constructor_refusesLongInterval() public {
        assertEq(
            _refusal(address(hub), owner, address(deskCpu), BPS, MIN, 1 days + 1),
            abi.encodeWithSelector(FrontDesk.IntervalTooLong.selector, 1 days + 1, 1 days)
        );
    }

    function test_constructor_refusesFakeCircuits() public {
        bytes memory want = abi.encodeWithSelector(FrontDesk.NotCPU.selector);
        MockCircuits unregistered = _processor(TRAILER); // processor code, not registered with the factory
        assertEq(_refusal(address(hub), owner, address(unregistered), BPS, MIN, INTERVAL), want, "unregistered");
        // registered but different code
        factory.register(address(factory));
        assertEq(_refusal(address(hub), owner, address(factory), BPS, MIN, INTERVAL), want, "other code");
    }
}

contract FrontDeskSiteTest is DeskBase {
    function test_switchOn_derivesEndpointOnChain() public view {
        assertEq(site, hub.endpointOf(hub.accountOf(address(siteCpu), SITE_ID)));
        FrontDesk.Site memory s = desk.siteOf(site);
        assertEq(s.circuits, address(siteCpu));
        assertEq(s.tokenId, SITE_ID);
        assertEq(s.holder, siteHolder);
        assertEq(s.floor, MIN);
        assertTrue(s.on);
    }

    function test_switchOn_emits() public {
        vm.expectEmit(address(desk));
        emit FrontDesk.SiteSwitchedOn(site, address(siteCpu), SITE_ID, siteHolder, 1 ether);
        vm.prank(siteHolder);
        desk.switchOn(address(siteCpu), SITE_ID, 1 ether);
    }

    function test_switchOn_refusesStranger() public {
        vm.prank(alice);
        vm.expectRevert(FrontDesk.NotSiteHolder.selector);
        desk.switchOn(address(siteCpu), SITE_ID, MIN);
    }

    function test_switchOn_refusesUnopenedContainer() public {
        siteCpu.mint(siteHolder, 8);
        vm.prank(siteHolder);
        vm.expectRevert(FrontDesk.NotOpened.selector);
        desk.switchOn(address(siteCpu), 8, MIN);
    }

    function test_switchOn_refusesFakeCircuits() public {
        MockCircuits fake = _processor(TRAILER); // processor code, not registered with the factory
        fake.mint(siteHolder, SITE_ID);
        hub.setOpened(hub.accountOf(address(fake), SITE_ID), true);
        vm.prank(siteHolder);
        vm.expectRevert(FrontDesk.NotCPU.selector);
        desk.switchOn(address(fake), SITE_ID, MIN);
    }

    function test_switchOn_refusesPostageOutOfRange() public {
        vm.startPrank(siteHolder);
        vm.expectRevert(abi.encodeWithSelector(FrontDesk.PostageBelowMinimum.selector, MIN - 1, MIN));
        desk.switchOn(address(siteCpu), SITE_ID, MIN - 1);
        vm.expectRevert(abi.encodeWithSelector(FrontDesk.PostageTooHigh.selector, 1 ether + 1, 1 ether));
        desk.switchOn(address(siteCpu), SITE_ID, 1 ether + 1);
        vm.stopPrank();
    }

    function test_switchOff_byHolderOnly() public {
        vm.prank(alice);
        vm.expectRevert(FrontDesk.NotSiteHolder.selector);
        desk.switchOff(site);
        vm.prank(siteHolder);
        desk.switchOff(site);
        assertFalse(desk.siteOf(site).on);
    }

    function test_switchOff_refusesUnknownSite() public {
        vm.prank(siteHolder);
        vm.expectRevert(FrontDesk.UnknownSite.selector);
        desk.switchOff(bytes32(uint256(123)));
    }
}

contract FrontDeskSubmitTest is DeskBase {
    function test_submit_deliversAndSplits() public {
        vm.expectEmit(address(desk));
        emit FrontDesk.Delivered(site, 0, alice, bytes32(uint256(9)), MIN, MIN - MIN * BPS / 10_000, MIN * BPS / 10_000);
        vm.prank(alice);
        uint256 idx = desk.submit{value: MIN}(site, bytes32(uint256(9)), NOTE, SITE_KEY);
        assertEq(idx, 0);
        assertEq(hub.inboxCount(site), 1);
        MockHub.Entry memory e = hub.inboxAt(site, 0);
        assertEq(e.from, desk.deskContainer());
        assertEq(e.digest, keccak256(abi.encodePacked(bytes32(uint256(9)), keccak256(NOTE))));

        uint256 deskShare = MIN * BPS / 10_000;
        assertEq(desk.deskBalance(), deskShare);
        assertEq(desk.siteBalance(site), MIN - deskShare);
        assertEq(address(desk).balance, MIN);
        assertEq(desk.deliveries(), 1);
        assertEq(desk.lastSentAt(alice), block.timestamp);

        FrontDesk.Receipt memory r = desk.receiptOf(site, 0);
        assertEq(r.sender, alice);
        assertEq(r.at, block.timestamp);
        assertEq(r.postage, MIN);
        assertEq(r.siteShare, MIN - deskShare);
        (bool ok, uint256 postage, bytes32 key) = desk.accepting(site);
        assertTrue(ok);
        assertEq(postage, MIN);
        assertEq(key, SITE_KEY);
    }

    function test_submit_refusesPostageOutsideFloorAndCap() public {
        _submit(bob); // sibling success at exactly the floor
        vm.deal(alice, 2 ether);
        vm.startPrank(alice);
        vm.expectRevert(abi.encodeWithSelector(FrontDesk.PostageTooLow.selector, MIN - 1, MIN));
        desk.submit{value: MIN - 1}(site, bytes32(0), NOTE, SITE_KEY);
        vm.expectRevert(abi.encodeWithSelector(FrontDesk.PostageTooLow.selector, 0, MIN));
        desk.submit(site, bytes32(0), NOTE, SITE_KEY);
        vm.expectRevert(abi.encodeWithSelector(FrontDesk.PostageTooHigh.selector, 1 ether + 1, 1 ether));
        desk.submit{value: 1 ether + 1}(site, bytes32(0), NOTE, SITE_KEY);
        vm.stopPrank();
        assertEq(desk.lastSentAt(alice), 0);
    }

    function test_submit_paysMoreThanFloorAllSplit() public {
        uint256 paid = MIN + 12_345;
        vm.prank(alice);
        uint256 idx = desk.submit{value: paid}(site, bytes32(0), NOTE, SITE_KEY);
        uint256 deskShare = paid * BPS / 10_000;
        assertEq(desk.deskBalance(), deskShare);
        assertEq(desk.siteBalance(site), paid - deskShare);
        assertEq(desk.receiptOf(site, idx).postage, paid);
        // the cap itself is accepted
        vm.warp(block.timestamp + INTERVAL);
        vm.deal(alice, 1 ether);
        vm.prank(alice);
        desk.submit{value: 1 ether}(site, bytes32(0), _note(), SITE_KEY);
    }

    function test_submit_refusesSwitchedOffSite() public {
        _submit(bob);
        vm.prank(siteHolder);
        desk.switchOff(site);
        vm.prank(alice);
        vm.expectRevert(FrontDesk.SiteOff.selector);
        desk.submit{value: MIN}(site, bytes32(0), NOTE, SITE_KEY);
        (bool ok,,) = desk.accepting(site);
        assertFalse(ok);
        // and on again
        vm.prank(siteHolder);
        desk.switchOn(address(siteCpu), SITE_ID, MIN);
        _submit(alice);
    }

    function test_submit_refusesUnknownSite() public {
        vm.prank(alice);
        vm.expectRevert(FrontDesk.UnknownSite.selector);
        desk.submit{value: MIN}(bytes32(uint256(5)), bytes32(0), NOTE, SITE_KEY);
    }

    function test_submit_rateLimitPerSender() public {
        uint256 t0 = block.timestamp;
        _submit(alice);
        vm.prank(alice);
        vm.expectRevert(abi.encodeWithSelector(FrontDesk.RateLimited.selector, t0 + INTERVAL));
        desk.submit{value: MIN}(site, bytes32(0), NOTE, SITE_KEY);
        vm.warp(t0 + INTERVAL - 1);
        vm.prank(alice);
        vm.expectRevert(abi.encodeWithSelector(FrontDesk.RateLimited.selector, t0 + INTERVAL));
        desk.submit{value: MIN}(site, bytes32(0), NOTE, SITE_KEY);
        _submit(bob); // another sender is not limited
        vm.warp(t0 + INTERVAL);
        assertEq(_submit(alice), 2);
    }

    function test_submit_refusesBeforeDeskHoldsCircuit() public {
        FrontDesk fresh = _newDesk(2, BPS, MIN, INTERVAL);
        vm.prank(siteHolder);
        bytes32 s = fresh.switchOn(address(siteCpu), SITE_ID, MIN);
        vm.prank(alice);
        vm.expectRevert(FrontDesk.DeskNotReady.selector);
        fresh.submit{value: MIN}(s, bytes32(0), NOTE, SITE_KEY);
    }

    function test_submit_hubRefusalKeepsNothing() public {
        _submit(bob);
        uint256 deskBefore = desk.deskBalance();
        uint256 siteBefore = desk.siteBalance(site);
        uint256 aliceBefore = alice.balance;
        vm.prank(alice);
        vm.expectRevert(MockHub.EmptyPayload.selector);
        desk.submit{value: MIN}(site, bytes32(0), "", SITE_KEY);
        vm.prank(alice);
        vm.expectRevert(abi.encodeWithSelector(MockHub.PayloadTooLarge.selector, 16_001, 16_000));
        desk.submit{value: MIN}(site, bytes32(0), new bytes(16_001), SITE_KEY);
        assertEq(desk.deskBalance(), deskBefore);
        assertEq(desk.siteBalance(site), siteBefore);
        assertEq(desk.deliveries(), 1);
        assertEq(desk.lastSentAt(alice), 0);
        assertEq(alice.balance, aliceBefore);
        assertEq(address(desk).balance, MIN);
        // the largest payload the hub takes still goes through
        vm.prank(alice);
        desk.submit{value: MIN}(site, bytes32(0), new bytes(16_000), SITE_KEY);
    }

    function test_submit_refusesAfterSiteSold() public {
        _submit(alice);
        address buyer = makeAddr("buyer");
        vm.prank(siteHolder);
        siteCpu.transferFrom(siteHolder, buyer, SITE_ID);
        vm.prank(bob);
        vm.expectRevert(FrontDesk.SiteHolderChanged.selector);
        desk.submit{value: MIN}(site, bytes32(0), NOTE, SITE_KEY);
        (bool ok,,) = desk.accepting(site);
        assertFalse(ok);
        // the buyer publishes a key, switches on again and mail flows
        vm.prank(buyer);
        hub.publishKey(address(siteCpu), SITE_ID, bytes32(uint256(0xb0b)));
        vm.prank(buyer);
        desk.switchOn(address(siteCpu), SITE_ID, 2 * MIN);
        vm.prank(bob);
        desk.submit{value: 2 * MIN}(site, bytes32(0), _note(), bytes32(uint256(0xb0b)));
    }

    function test_submit_refusesBurnedSite() public {
        siteCpu.burn(SITE_ID);
        vm.prank(alice);
        vm.expectRevert(FrontDesk.SiteHolderChanged.selector);
        desk.submit{value: MIN}(site, bytes32(0), NOTE, SITE_KEY);
    }
}

contract FrontDeskMoneyTest is DeskBase {
    function test_withdrawSite_paysCurrentHolder() public {
        _submit(alice);
        _submit(bob);
        uint256 share = 2 * (MIN - MIN * BPS / 10_000);
        address payable to = payable(makeAddr("siteWallet"));
        vm.expectEmit(address(desk));
        emit FrontDesk.SiteWithdrawn(site, siteHolder, to, share);
        vm.prank(siteHolder);
        desk.withdrawSite(site, to);
        assertEq(to.balance, share);
        assertEq(desk.siteBalance(site), 0);
        assertEq(address(desk).balance, desk.deskBalance());
        vm.prank(siteHolder);
        vm.expectRevert(FrontDesk.NothingToWithdraw.selector);
        desk.withdrawSite(site, to);
    }

    function test_withdrawSite_refusals() public {
        _submit(alice);
        vm.prank(alice);
        vm.expectRevert(FrontDesk.NotSiteHolder.selector);
        desk.withdrawSite(site, payable(alice));
        vm.prank(siteHolder);
        vm.expectRevert(FrontDesk.ZeroAddress.selector);
        desk.withdrawSite(site, payable(address(0)));
        vm.prank(siteHolder);
        vm.expectRevert(FrontDesk.UnknownSite.selector);
        desk.withdrawSite(bytes32(uint256(1)), payable(siteHolder));
        Refuser refuser = new Refuser();
        vm.prank(siteHolder);
        vm.expectRevert(FrontDesk.TransferFailed.selector);
        desk.withdrawSite(site, payable(address(refuser)));
        assertGt(desk.siteBalance(site), 0);
    }

    function test_withdrawSite_formerHolderRefusedAfterSale() public {
        _submit(alice);
        uint256 share = desk.siteBalance(site);
        address buyer = makeAddr("buyer");
        vm.prank(siteHolder);
        siteCpu.transferFrom(siteHolder, buyer, SITE_ID);
        vm.prank(siteHolder);
        vm.expectRevert(FrontDesk.NotSiteHolder.selector);
        desk.withdrawSite(site, payable(siteHolder));
        vm.prank(buyer);
        desk.withdrawSite(site, payable(buyer));
        assertEq(buyer.balance, share);
    }

    function test_withdrawDesk_ownerOnly() public {
        _submit(alice);
        uint256 share = MIN * BPS / 10_000;
        vm.prank(alice);
        vm.expectRevert(FrontDesk.NotOwner.selector);
        desk.withdrawDesk(payable(alice));
        vm.prank(owner);
        vm.expectRevert(FrontDesk.ZeroAddress.selector);
        desk.withdrawDesk(payable(address(0)));
        vm.prank(owner);
        desk.withdrawDesk(payable(owner));
        assertEq(owner.balance, share);
        vm.prank(owner);
        vm.expectRevert(FrontDesk.NothingToWithdraw.selector);
        desk.withdrawDesk(payable(owner));
    }

    function test_retire_returnsCircuitAndKeepsBalances() public {
        _submit(alice);
        address back = makeAddr("back");
        vm.prank(alice);
        vm.expectRevert(FrontDesk.NotOwner.selector);
        desk.retire(back);
        vm.prank(owner);
        desk.retire(back);
        assertTrue(desk.retired());
        assertEq(deskCpu.ownerOf(DESK_ID), back);

        vm.warp(block.timestamp + 1 days);
        vm.prank(bob);
        vm.expectRevert(FrontDesk.DeskRetired.selector);
        desk.submit{value: MIN}(site, bytes32(0), NOTE, SITE_KEY);
        vm.prank(siteHolder);
        vm.expectRevert(FrontDesk.DeskRetired.selector);
        desk.switchOn(address(siteCpu), SITE_ID, MIN);
        vm.prank(owner);
        vm.expectRevert(FrontDesk.DeskRetired.selector);
        desk.retire(back);

        // money stays withdrawable
        vm.prank(siteHolder);
        desk.withdrawSite(site, payable(siteHolder));
        vm.prank(owner);
        desk.withdrawDesk(payable(owner));
        assertEq(address(desk).balance, 0);
        // switching off still works
        vm.prank(siteHolder);
        desk.switchOff(site);
        // the circuit cannot be sent back to a retired desk
        vm.prank(back);
        vm.expectRevert(FrontDesk.WrongNFT.selector);
        deskCpu.safeTransferFrom(back, address(desk), DESK_ID);
    }

    function test_retire_refusesWithoutCircuitOrRecipient() public {
        vm.prank(owner);
        vm.expectRevert(FrontDesk.ZeroAddress.selector);
        desk.retire(address(0));
        FrontDesk fresh = _newDesk(2, BPS, MIN, INTERVAL);
        vm.prank(owner);
        vm.expectRevert(FrontDesk.DeskNotReady.selector);
        fresh.retire(owner);
    }

    function test_onERC721Received_onlyDeskCircuit() public {
        deskCpu.mint(alice, 99);
        vm.prank(alice);
        vm.expectRevert(FrontDesk.WrongNFT.selector);
        deskCpu.safeTransferFrom(alice, address(desk), 99);
        siteCpu.mint(alice, DESK_ID);
        vm.prank(alice);
        vm.expectRevert(FrontDesk.WrongNFT.selector);
        siteCpu.safeTransferFrom(alice, address(desk), DESK_ID);
    }

    function test_plainTransferRefused() public {
        vm.prank(alice);
        (bool ok,) = address(desk).call{value: 1}("");
        assertFalse(ok);
    }
}

contract FrontDeskAttackTest is DeskBase {
    function test_reentry_throughHub_intoSubmit() public {
        _submit(bob); // sibling success
        hub.setReenter(address(desk), abi.encodeCall(FrontDesk.submit, (site, bytes32(0), NOTE, SITE_KEY)));
        vm.prank(alice);
        vm.expectRevert(FrontDesk.Reentrancy.selector);
        desk.submit{value: MIN}(site, bytes32(0), NOTE, SITE_KEY);
    }

    function test_reentry_throughHub_intoWithdrawSite() public {
        _submit(bob);
        hub.setReenter(address(desk), abi.encodeCall(FrontDesk.withdrawSite, (site, payable(address(hub)))));
        vm.prank(alice);
        vm.expectRevert(FrontDesk.Reentrancy.selector);
        desk.submit{value: MIN}(site, bytes32(0), NOTE, SITE_KEY);
        assertEq(desk.siteBalance(site), MIN - MIN * BPS / 10_000);
    }

    function test_reentry_throughHub_intoSwitchOff() public {
        _submit(bob);
        hub.setReenter(address(desk), abi.encodeCall(FrontDesk.switchOff, (site)));
        vm.prank(alice);
        vm.expectRevert(FrontDesk.Reentrancy.selector);
        desk.submit{value: MIN}(site, bytes32(0), NOTE, SITE_KEY);
    }

    function test_reentry_throughNFT_duringRetire() public {
        _submit(alice);
        // the circuit contract tries to pull the site's money while the desk hands back its NFT
        deskCpu.setHook(address(desk), abi.encodeCall(FrontDesk.withdrawSite, (site, payable(address(deskCpu)))));
        vm.prank(owner);
        desk.retire(owner);
        assertFalse(deskCpu.hookOk());
        assertEq(bytes4(deskCpu.hookResult()), FrontDesk.Reentrancy.selector);
        assertEq(desk.siteBalance(site), MIN - MIN * BPS / 10_000);
    }

    function test_reentry_throughWithdrawalRecipient() public {
        _submit(alice);
        _submit(bob);
        uint256 share = desk.siteBalance(site);
        Reenterer r = new Reenterer();
        r.arm(address(desk), abi.encodeCall(FrontDesk.withdrawSite, (site, payable(address(r)))));
        vm.prank(siteHolder);
        desk.withdrawSite(site, payable(address(r)));
        assertEq(r.received(), share, "paid once");
        assertEq(bytes4(r.lastError()), FrontDesk.Reentrancy.selector);
        assertEq(desk.siteBalance(site), 0);
    }

    function test_attack_switchedOffSiteGetsNoNote() public {
        // a second site, switched off: a note addressed to it is refused and nothing reaches its inbox
        address other = makeAddr("other");
        siteCpu.mint(other, 9);
        hub.setOpened(hub.accountOf(address(siteCpu), 9), true);
        vm.prank(other);
        hub.publishKey(address(siteCpu), 9, bytes32(uint256(0x9)));
        vm.prank(other);
        bytes32 site2 = desk.switchOn(address(siteCpu), 9, MIN);
        vm.prank(other);
        desk.switchOff(site2);
        vm.prank(alice);
        vm.expectRevert(FrontDesk.SiteOff.selector);
        desk.submit{value: MIN}(site2, bytes32(0), NOTE, SITE_KEY);
        assertEq(hub.inboxCount(site2), 0);
    }
}

contract FrontDeskFuzzTest is DeskBase {
    function testFuzz_splitAddsUpAndRoundsForSite(uint256 postage, uint256 bps) public {
        postage = bound(postage, 1, 1 ether);
        bps = bound(bps, 0, 5_000);
        FrontDesk d = _newDesk(3, bps, 1, 0);
        deskCpu.mint(owner, 3);
        hub.setOpened(hub.accountOf(address(deskCpu), 3), true);
        vm.prank(owner);
        deskCpu.safeTransferFrom(owner, address(d), 3);
        vm.prank(siteHolder);
        bytes32 s = d.switchOn(address(siteCpu), SITE_ID, postage);
        vm.deal(alice, postage);
        vm.prank(alice);
        d.submit{value: postage}(s, bytes32(0), NOTE, SITE_KEY);
        uint256 deskShare = d.deskBalance();
        assertEq(deskShare + d.siteBalance(s), postage);
        assertEq(deskShare, postage * bps / 10_000);
        assertLe(deskShare * 10_000, postage * bps);
        assertEq(address(d).balance, postage);
    }

    function testFuzz_rateLimitBoundary(uint256 wait) public {
        wait = bound(wait, 0, 3 * INTERVAL);
        uint256 t0 = block.timestamp;
        _submit(alice);
        vm.warp(t0 + wait);
        vm.prank(alice);
        if (wait < INTERVAL) {
            vm.expectRevert(abi.encodeWithSelector(FrontDesk.RateLimited.selector, t0 + INTERVAL));
            desk.submit{value: MIN}(site, bytes32(0), NOTE, SITE_KEY);
        } else {
            desk.submit{value: MIN}(site, bytes32(0), _note(), SITE_KEY);
            assertEq(desk.lastSentAt(alice), t0 + wait);
        }
    }

    function testFuzz_postageFloorAndCap(uint256 value) public {
        value = bound(value, 0, 2 ether);
        vm.deal(alice, value);
        vm.prank(alice);
        if (value < MIN) {
            vm.expectRevert(abi.encodeWithSelector(FrontDesk.PostageTooLow.selector, value, MIN));
            desk.submit{value: value}(site, bytes32(0), NOTE, SITE_KEY);
        } else if (value > 1 ether) {
            vm.expectRevert(abi.encodeWithSelector(FrontDesk.PostageTooHigh.selector, value, 1 ether));
            desk.submit{value: value}(site, bytes32(0), NOTE, SITE_KEY);
        } else {
            desk.submit{value: value}(site, bytes32(0), _note(), SITE_KEY);
            assertEq(desk.deskBalance() + desk.siteBalance(site), value);
            assertEq(address(desk).balance, value);
        }
    }
}

/// Security review findings M1, M2, L2 (2026-11-17). New errors are named by selector so that these tests compile against the
/// desk before the fix and fail for the right reason.
contract FrontDeskReviewTest is DeskBase {
    bytes4 constant SITE_BOUND = bytes4(keccak256("SiteBound()"));
    bytes4 constant DUPLICATE_NOTE = bytes4(keccak256("DuplicateNote()"));
    bytes4 constant NO_USABLE_KEY = bytes4(keccak256("NoUsableKey()"));

    /// M1: a hub upgraded to map another genuine circuit onto a bound site's container cannot rebind that site, and
    /// the site's balance stays with the holder of the circuit it was bound to.
    function test_switchOn_refusesRebindOfBoundSite() public {
        _submit(alice);
        _submit(bob);
        uint256 owed = desk.siteBalance(site);
        assertGt(owed, 0);

        address attacker = makeAddr("attacker");
        siteCpu.mint(attacker, 66);
        address victimContainer = hub.accountOf(address(siteCpu), SITE_ID);
        hub.setAccountOverride(address(siteCpu), 66, victimContainer); // the lying hub
        vm.prank(attacker);
        hub.publishKey(address(siteCpu), 66, bytes32(uint256(0xbad)));
        assertEq(hub.endpointOf(hub.accountOf(address(siteCpu), 66)), site);

        vm.prank(attacker);
        vm.expectRevert(SITE_BOUND);
        desk.switchOn(address(siteCpu), 66, MIN);

        FrontDesk.Site memory s = desk.siteOf(site);
        assertEq(s.circuits, address(siteCpu));
        assertEq(s.tokenId, SITE_ID);
        assertEq(s.holder, siteHolder);
        vm.prank(attacker);
        vm.expectRevert(FrontDesk.NotSiteHolder.selector);
        desk.withdrawSite(site, payable(attacker));
        vm.prank(siteHolder);
        desk.withdrawSite(site, payable(siteHolder));
        assertEq(siteHolder.balance, owed);
    }

    /// M2: the same sealed note (same site, ref and payload) is delivered once. A copy is refused whoever pays.
    function test_submit_refusesDuplicateNote() public {
        bytes memory p = _note();
        vm.prank(bob);
        desk.submit{value: MIN}(site, bytes32(0), p, SITE_KEY); // sibling success
        uint256 inbox = hub.inboxCount(site);

        vm.prank(alice); // another payer, not rate limited
        vm.expectRevert(DUPLICATE_NOTE);
        desk.submit{value: MIN}(site, bytes32(0), p, SITE_KEY);

        vm.warp(block.timestamp + INTERVAL); // the same payer, past the rate limit
        vm.prank(bob);
        vm.expectRevert(DUPLICATE_NOTE);
        desk.submit{value: MIN}(site, bytes32(0), p, SITE_KEY);

        assertEq(hub.inboxCount(site), inbox);
        assertEq(desk.receiptOf(site, 0).sender, bob);
        // a different payload from the same payer goes through
        vm.prank(bob);
        desk.submit{value: MIN}(site, bytes32(0), _note(), SITE_KEY);
    }

    /// L2: a site whose holder has no usable TapeSend key cannot be switched on; visitors could not seal to it.
    function test_switchOn_refusesSiteWithoutUsableKey() public {
        siteCpu.mint(bob, 8);
        hub.setOpened(hub.accountOf(address(siteCpu), 8), true);
        vm.prank(bob);
        vm.expectRevert(NO_USABLE_KEY);
        desk.switchOn(address(siteCpu), 8, MIN);
        // the key published by a former holder is not usable for the next one
        vm.prank(bob);
        hub.publishKey(address(siteCpu), 8, bytes32(uint256(0x8)));
        vm.prank(bob);
        siteCpu.transferFrom(bob, alice, 8);
        vm.prank(alice);
        vm.expectRevert(NO_USABLE_KEY);
        desk.switchOn(address(siteCpu), 8, MIN);
        // sibling success: the new holder publishes a key and switches on
        vm.prank(alice);
        hub.publishKey(address(siteCpu), 8, bytes32(uint256(0xa11ce)));
        vm.prank(alice);
        desk.switchOn(address(siteCpu), 8, MIN);
    }
}

/// Security review (2026-11-17): a note sealed to a key that is no longer the site's usable key is refused
/// before any charge, so a sale plus a new switch-on, or a key change, cannot turn it into a paid, unreadable note.
contract FrontDeskSealedKeyTest is DeskBase {
    bytes32 constant BUYER_KEY = bytes32(uint256(0xb0b));

    function test_submit_refusesNoteSealedBeforeSaleAndNewSwitchOn() public {
        _submit(bob); // sibling success, sealed to SITE_KEY
        bytes memory sealedToFormerHolder = _note();
        address buyer = makeAddr("buyer");
        vm.prank(siteHolder);
        siteCpu.transferFrom(siteHolder, buyer, SITE_ID);
        vm.prank(buyer);
        hub.publishKey(address(siteCpu), SITE_ID, BUYER_KEY);
        vm.prank(buyer);
        desk.switchOn(address(siteCpu), SITE_ID, MIN);

        uint256 siteBefore = desk.siteBalance(site);
        uint256 aliceBefore = alice.balance;
        uint256 inbox = hub.inboxCount(site);
        vm.prank(alice);
        vm.expectRevert(FrontDesk.SiteKeyChanged.selector);
        desk.submit{value: MIN}(site, bytes32(0), sealedToFormerHolder, SITE_KEY);
        assertEq(desk.siteBalance(site), siteBefore);
        assertEq(alice.balance, aliceBefore);
        assertEq(hub.inboxCount(site), inbox);
        assertEq(desk.lastSentAt(alice), 0);

        // sealed again to the buyer's key, it goes through
        vm.prank(alice);
        desk.submit{value: MIN}(site, bytes32(0), _note(), BUYER_KEY);
        assertEq(hub.inboxCount(site), inbox + 1);
    }

    function test_submit_refusesAfterKeyChange() public {
        _submit(bob);
        bytes32 newKey = bytes32(uint256(0x2));
        vm.prank(siteHolder);
        hub.publishKey(address(siteCpu), SITE_ID, newKey);
        vm.prank(alice);
        vm.expectRevert(FrontDesk.SiteKeyChanged.selector);
        desk.submit{value: MIN}(site, bytes32(0), _note(), SITE_KEY);
        (bool ok,, bytes32 key) = desk.accepting(site);
        assertTrue(ok);
        assertEq(key, newKey);
        vm.prank(alice);
        desk.submit{value: MIN}(site, bytes32(0), _note(), newKey);
    }

    function test_submit_refusesKeyThatIsNotTheSites() public {
        _submit(bob);
        vm.startPrank(alice);
        vm.expectRevert(FrontDesk.SiteKeyChanged.selector);
        desk.submit{value: MIN}(site, bytes32(0), _note(), bytes32(uint256(0xdead)));
        vm.expectRevert(FrontDesk.SiteKeyChanged.selector);
        desk.submit{value: MIN}(site, bytes32(0), _note(), bytes32(0));
        vm.stopPrank();
    }

    /// After a sale the former holder's key is not usable, so the page sees no key to seal to.
    function test_accepting_noKeyAfterSale() public {
        address buyer = makeAddr("buyer");
        vm.prank(siteHolder);
        siteCpu.transferFrom(siteHolder, buyer, SITE_ID);
        (bool ok, uint256 floor, bytes32 key) = desk.accepting(site);
        assertFalse(ok);
        assertEq(floor, MIN);
        assertEq(key, bytes32(0));
        (ok, floor, key) = desk.accepting(bytes32(uint256(5)));
        assertFalse(ok);
        assertEq(key, bytes32(0));
    }
}

/// Security review (2026-11-17): each guard has a test that fails when the guard alone is removed.
contract FrontDeskGuardTest is DeskBase {
    /// The hub says the stranger is the current holder, but the NFT says otherwise: refused.
    function test_switchOn_refusesWhenOnlyTheHubSaysHolder() public {
        hub.setCurrentOverride(address(siteCpu), SITE_ID, alice);
        vm.prank(alice);
        vm.expectRevert(FrontDesk.NotSiteHolder.selector);
        desk.switchOn(address(siteCpu), SITE_ID, MIN);
    }

    /// The NFT says the caller holds the site, but the hub disagrees: refused.
    function test_switchOn_refusesWhenOnlyTheNFTSaysHolder() public {
        vm.prank(siteHolder);
        desk.switchOn(address(siteCpu), SITE_ID, 2 * MIN); // sibling success
        hub.setCurrentOverride(address(siteCpu), SITE_ID, alice);
        vm.prank(siteHolder);
        vm.expectRevert(FrontDesk.NotSiteHolder.selector);
        desk.switchOn(address(siteCpu), SITE_ID, MIN);
    }

    /// A processor registered with the factory but with other code is not genuine.
    function test_switchOn_refusesRegisteredProcessorWithOtherCode() public {
        MockFactory otherCode = new MockFactory(); // any contract whose code hash differs from the processors'
        factory.register(address(otherCode));
        vm.prank(siteHolder);
        vm.expectRevert(FrontDesk.NotCPU.selector);
        desk.switchOn(address(otherCode), SITE_ID, MIN);
    }

    /// The site NFT now sits with a contract (escrow, pool) that re-enters withdrawSite when paid: paid once.
    /// A second site holds enough that a second payout would be possible if the desk allowed it.
    function test_reentry_contractHolderPaidOnce() public {
        _submit(alice);
        _submit(bob);
        uint256 share = desk.siteBalance(site);
        address other = makeAddr("other");
        siteCpu.mint(other, 9);
        hub.setOpened(hub.accountOf(address(siteCpu), 9), true);
        vm.prank(other);
        hub.publishKey(address(siteCpu), 9, bytes32(uint256(0x9)));
        vm.prank(other);
        bytes32 site2 = desk.switchOn(address(siteCpu), 9, MIN);
        address carol = makeAddr("carol");
        vm.deal(carol, 1 ether);
        vm.prank(carol);
        desk.submit{value: 1 ether}(site2, bytes32(0), _note(), bytes32(uint256(0x9)));
        assertGe(address(desk).balance, 3 * share, "room for a second payout");
        Reenterer r = new Reenterer();
        vm.prank(siteHolder);
        siteCpu.transferFrom(siteHolder, address(r), SITE_ID);
        r.arm(address(desk), abi.encodeCall(FrontDesk.withdrawSite, (site, payable(address(r)))));
        r.exec(address(desk), abi.encodeCall(FrontDesk.withdrawSite, (site, payable(address(r)))));
        assertEq(r.received(), share, "paid once");
        assertEq(bytes4(r.lastError()), FrontDesk.Reentrancy.selector);
        assertEq(desk.siteBalance(site), 0);
        assertEq(address(desk).balance, desk.deskBalance() + desk.siteBalance(site2), "the other site is still backed");
    }

    /// switchOn re-entered from inside the hub call of submit hits the lock.
    function test_reentry_throughHub_intoSwitchOn() public {
        _submit(bob);
        hub.setReenter(address(desk), abi.encodeCall(FrontDesk.switchOn, (address(siteCpu), SITE_ID, MIN)));
        vm.prank(alice);
        vm.expectRevert(FrontDesk.Reentrancy.selector);
        desk.submit{value: MIN}(site, bytes32(0), _note(), SITE_KEY);
    }

    /// An owner that is a contract and re-enters withdrawDesk when paid: paid once, stopped by the lock.
    function test_reentry_contractOwnerPaidOnce() public {
        Reenterer r = new Reenterer();
        FrontDesk d = new FrontDesk(
            address(hub), address(r), address(deskCpu), 4, BPS, MIN, INTERVAL, CODE_LEN, PREFIX_LEN, PREFIX_HASH
        );
        deskCpu.mint(owner, 4);
        hub.setOpened(hub.accountOf(address(deskCpu), 4), true);
        vm.prank(owner);
        deskCpu.safeTransferFrom(owner, address(d), 4);
        vm.prank(siteHolder);
        bytes32 s = d.switchOn(address(siteCpu), SITE_ID, MIN);
        vm.prank(alice);
        d.submit{value: MIN}(s, bytes32(0), _note(), SITE_KEY);
        uint256 share = d.deskBalance();
        assertGt(share, 0);
        r.arm(address(d), abi.encodeCall(FrontDesk.withdrawDesk, (payable(address(r)))));
        r.exec(address(d), abi.encodeCall(FrontDesk.withdrawDesk, (payable(address(r)))));
        assertEq(r.received(), share, "paid once");
        assertEq(bytes4(r.lastError()), FrontDesk.Reentrancy.selector);
        assertEq(d.deskBalance(), 0);
    }
}

/// The processor code rule (hub upgrade of 2026-11-18): exact code length, the hash of the code before the compiler
/// metadata, and the factory. Each fixture differs from a genuine processor in one respect only.
contract FrontDeskCodeRuleTest is DeskBase {
    function _deployWith(address h, address c, uint256 len, uint256 plen, bytes32 ph) internal returns (FrontDesk) {
        return new FrontDesk(h, owner, c, DESK_ID, BPS, MIN, INTERVAL, len, plen, ph);
    }

    /// The revert data of a deploy that must fail; a deploy that succeeds fails the test. (try/catch rather than
    /// vm.expectRevert: the removal test showed a second expectRevert on a CREATE in one test did not bite.)
    function _refusal(address h, address c, uint256 len, uint256 plen, bytes32 ph) internal returns (bytes memory) {
        try new FrontDesk(h, owner, c, DESK_ID, BPS, MIN, INTERVAL, len, plen, ph) returns (FrontDesk d) {
            revert(string.concat("deploy not refused: ", vm.toString(address(d))));
        } catch (bytes memory err) {
            return err;
        }
    }

    function _refusedWith(bytes4 want, address h, address c, uint256 len, uint256 plen, bytes32 ph) internal {
        assertEq(_refusal(h, c, len, plen, ph), abi.encodeWithSelector(want));
    }

    /// Same prefix, other metadata of the same length: accepted at deploy, and as a site through publishKey,
    /// switchOn and submit.
    function test_genuine_acceptsMetadataVariant() public {
        MockCircuits v = _processor(hex"a26469706673582212201122334455667788");
        factory.register(address(v));
        assertTrue(address(v).codehash != address(deskCpu).codehash, "full code hash differs");
        assertEq(address(v).code.length, CODE_LEN);
        FrontDesk d = _deployWith(address(hub), address(v), CODE_LEN, PREFIX_LEN, PREFIX_HASH);
        assertEq(d.deskCircuits(), address(v));

        v.mint(siteHolder, 3);
        hub.setOpened(hub.accountOf(address(v), 3), true);
        vm.prank(siteHolder);
        hub.publishKey(address(v), 3, SITE_KEY);
        vm.prank(siteHolder);
        bytes32 s = desk.switchOn(address(v), 3, MIN);
        vm.prank(alice);
        uint256 idx = desk.submit{value: MIN}(s, bytes32(0), _note(), SITE_KEY);
        assertEq(hub.inboxCount(s), idx + 1);
    }

    /// Same prefix, code one byte longer or one byte shorter, registered: refused at deploy and at switch-on.
    function test_genuine_refusesWrongLength() public {
        MockCircuits longer = _processor(bytes.concat(TRAILER, hex"00"));
        MockCircuits shorter = _processor(hex"a2646970667358221220aabbccddeeff00");
        factory.register(address(longer));
        factory.register(address(shorter));
        assertEq(address(longer).code.length, CODE_LEN + 1);
        assertEq(address(shorter).code.length, CODE_LEN - 1);
        MockCircuits[2] memory fakes = [longer, shorter];
        for (uint256 i = 0; i < 2; i++) {
            _refusedWith(FrontDesk.NotCPU.selector, address(hub), address(fakes[i]), CODE_LEN, PREFIX_LEN, PREFIX_HASH);
            fakes[i].mint(siteHolder, SITE_ID);
            vm.prank(siteHolder);
            vm.expectRevert(FrontDesk.NotCPU.selector);
            desk.switchOn(address(fakes[i]), SITE_ID, MIN);
        }
    }

    /// Same length, one byte of the prefix changed (its last byte, then its first), registered: refused.
    function test_genuine_refusesWrongPrefix() public {
        uint256[2] memory at = [PREFIX_LEN - 1, 0];
        for (uint256 i = 0; i < 2; i++) {
            bytes memory code = bytes.concat(type(MockCircuits).runtimeCode, TRAILER);
            code[at[i]] = bytes1(uint8(code[at[i]]) ^ 0x01);
            MockCircuits f = new MockCircuits();
            vm.etch(address(f), code);
            factory.register(address(f));
            assertEq(address(f).code.length, CODE_LEN);
            _refusedWith(FrontDesk.NotCPU.selector, address(hub), address(f), CODE_LEN, PREFIX_LEN, PREFIX_HASH);
            vm.prank(siteHolder);
            vm.expectRevert(FrontDesk.NotCPU.selector);
            desk.switchOn(address(f), SITE_ID, MIN);
        }
    }

    /// A deploy whose rule differs from the hub's in any one value is refused.
    function test_constructor_refusesRuleThatDisagreesWithHub() public {
        _refusedWith(
            FrontDesk.CodeRuleMismatch.selector, address(hub), address(deskCpu),
            CODE_LEN + 1, PREFIX_LEN, PREFIX_HASH
        );
        _refusedWith(
            FrontDesk.CodeRuleMismatch.selector, address(hub), address(deskCpu),
            CODE_LEN, PREFIX_LEN - 1, PREFIX_HASH
        );
        _refusedWith(
            FrontDesk.CodeRuleMismatch.selector, address(hub), address(deskCpu),
            CODE_LEN, PREFIX_LEN, PREFIX_HASH ^ bytes32(uint256(1))
        );
        // a hub with a shorter prefix also accepts the desk circuit; the desk's rule still has to be the hub's
        bytes memory base = type(MockCircuits).runtimeCode;
        bytes32 shortHash;
        uint256 shortLen = PREFIX_LEN - 1;
        assembly ("memory-safe") {
            shortHash := keccak256(add(base, 0x20), shortLen)
        }
        MockHub other = new MockHub(address(factory), CODE_LEN, shortLen, shortHash);
        _refusedWith(
            FrontDesk.CodeRuleMismatch.selector, address(other), address(deskCpu),
            CODE_LEN, PREFIX_LEN, PREFIX_HASH
        );
        _deployWith(address(other), address(deskCpu), CODE_LEN, shortLen, shortHash); // sibling success
    }

    /// An empty prefix, or a prefix longer than the code, is refused even when the hub reports the same rule.
    function test_constructor_refusesDegenerateRule() public {
        MockHub empty = new MockHub(address(factory), CODE_LEN, 0, keccak256(""));
        _refusedWith(FrontDesk.BadCodeRule.selector, address(empty), address(deskCpu), CODE_LEN, 0, keccak256(""));
        // past the end of the code the copy is zero-padded, so the hash of code then 0x00 would match
        bytes32 padded = keccak256(bytes.concat(type(MockCircuits).runtimeCode, TRAILER, hex"00"));
        MockHub over = new MockHub(address(factory), CODE_LEN, CODE_LEN + 1, padded);
        _refusedWith(FrontDesk.BadCodeRule.selector, address(over), address(deskCpu), CODE_LEN, CODE_LEN + 1, padded);
    }

    /// A hub that names a working factory but lacks the rule getters (as before the upgrade) refuses the deploy at
    /// the first getter; and a hub whose getter reverts makes the deploy revert with that getter's own error, for each
    /// of the three. Without the getter reads the deploy would pass both hubs (their factory accepts the circuit).
    function test_constructor_refusesHubWithoutRuleGetters() public {
        MockHubWithoutCodeRule preUpgrade = new MockHubWithoutCodeRule(address(factory));
        bytes memory none = _refusal(address(preUpgrade), address(deskCpu), CODE_LEN, PREFIX_LEN, PREFIX_HASH);
        assertEq(none, bytes(""), "no getters");
        string[3] memory getters = [string("circuitCodeLength()"), "circuitCodePrefixLength()", "circuitCodePrefix()"];
        for (uint256 i = 0; i < 3; i++) {
            bytes memory err = abi.encodePacked("getter reverted: ", getters[i]);
            vm.mockCallRevert(address(hub), abi.encodeWithSignature(getters[i]), err);
            assertEq(_refusal(address(hub), address(deskCpu), CODE_LEN, PREFIX_LEN, PREFIX_HASH), err, getters[i]);
            vm.clearMockedCalls();
        }
        _deployWith(address(hub), address(deskCpu), CODE_LEN, PREFIX_LEN, PREFIX_HASH); // sibling success
    }
}
