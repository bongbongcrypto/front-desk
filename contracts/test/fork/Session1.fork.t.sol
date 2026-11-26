// SPDX-License-Identifier: MIT
pragma solidity 0.8.28;

import {Test, console} from "forge-std/Test.sol";
import {FrontDesk} from "../../src/FrontDesk.sol";
import {DeployDesk} from "../../script/DeployDesk.s.sol";
import {IDeWebHub} from "./K1.fork.t.sol";

/// Transistor tokens of one processor (ERC-1155, id NAND() = 0). Selectors read from the deployed bytecode; the
/// price rule (amount x mintPrice + one protocolFee per call, any excess credited to owed(buyer)) was read from a real
/// mint on X Layer (tx 0xf1f968a5..., block 75,631,914).
interface ITransistors {
    function NAND() external view returns (uint256);
    function mintPrice() external view returns (uint256);
    function protocolFee() external view returns (uint256);
    function supplyCap() external view returns (uint256);
    function minted() external view returns (uint256);
    function owed(address) external view returns (uint256);
    function balanceOf(address, uint256) external view returns (uint256);
    function mint(uint256 id, uint256 amount) external payable;
}

/// A TapeOut processor (circuit NFT contract). `tapeout` per TAP-02 section 6.
interface IProcessor {
    function transistors() external view returns (address);
    function TAPEOUT_FEE() external view returns (uint256);
    function tapeout(bytes calldata netlist, uint32 nIn, uint32 nOut) external payable returns (uint256);
    function ownerOf(uint256) external view returns (address);
    function safeTransferFrom(address from, address to, uint256 tokenId) external;
}

/// Container opener. `open(address,uint256)` and `FEE()` from the deployed bytecode.
interface IOpener {
    function FEE() external view returns (uint256);
    function open(address circuits, uint256 tokenId) external payable;
}

/// @notice Rehearsal of the owner's mainnet session 1 (plan section 8, item of 11-22) on a fork of X Layer mainnet,
///         with a throwaway account funded on the fork with exactly the approved cap (0.35 OKB). Nothing is sent to
///         the chain. Every fee is read from the contract that charges it and checked against what left the account:
///         two circuits are fabricated (one NAND each) and their containers opened, the demo site publishes a key,
///         the desk is deployed and receives its circuit, the site switches on and sends the consent message, and a
///         second account with no circuit sends a note. The postage comes back to the owner through the two
///         withdrawals, so the session's net cost is fees plus gas.
/// @dev    Gas is execution gas measured here plus a fixed allowance per transaction for intrinsic and calldata
///         cost, priced at a ceiling of 0.04 gwei (2 x the 0.02 gwei read on 11-17). An estimate, not a measurement
///         of mainnet inclusion.
contract Session1ForkTest is Test {
    uint256 constant CAP = 0.35 ether;
    uint256 constant POSTAGE = 0.0005 ether;
    uint256 constant GAS_PRICE_CEILING = 0.04 gwei;
    uint256 constant TX_ALLOWANCE = 60_000; // intrinsic 21,000 plus calldata, generous for every step below
    uint64 constant XLAYER_CHAIN_BIT = 1 << 2;
    /// one NAND of the two constants: opcode 0x00, a = 0, b = 0 (TAP-02 section 2); nIn = 0, nOut = 1
    bytes constant NETLIST = hex"00000000000000";

    IDeWebHub hub;
    IProcessor cpu;
    ITransistors tr;
    IOpener opener;
    address owner;
    address visitor;

    // money and gas ledger
    uint256 feesPaid;
    uint256 gasTotal;
    uint256 txCount;
    string ledger = "session1";

    function setUp() public {
        require(block.chainid == 196, "session 1 rehearsal must run on a fork of X Layer mainnet (chain 196)");
        string memory cfg = vm.readFile("k1/config.json");
        hub = IDeWebHub(vm.parseJsonAddress(cfg, ".hub"));
        cpu = IProcessor(vm.parseJsonAddress(cfg, ".session1.processor"));
        opener = IOpener(vm.parseJsonAddress(cfg, ".session1.opener"));
        tr = ITransistors(cpu.transistors());
        owner = makeAddr("session1-owner");
        visitor = makeAddr("session1-visitor");
        assertEq(owner.code.length, 0);
        assertEq(visitor.code.length, 0);
        vm.deal(owner, CAP);
        vm.deal(visitor, 0);
    }

    // state shared by the steps below (kept in storage to stay within the stack limit)
    uint256 transistorCost;
    uint256 tapeoutFee;
    uint256 openFee;
    uint256 deskId;
    uint256 siteId;
    address deskContainer;
    bytes32 siteKey;
    FrontDesk desk;
    bytes32 site;
    uint256 gasCost;
    uint256 deployGasAllowed;

    function test_Session1_fitsTheCapAndEveryFeeIsTheOneRead() public {
        _readPrices();
        (deskId, deskContainer) = _fabricateAndOpen("desk");
        (siteId,) = _fabricateAndOpen("site");
        assertEq(feesPaid, 2 * (transistorCost + tapeoutFee + openFee), "fees = two circuits at the read prices");
        _publishKeyAndDeploy();
        _switchOnAndConsent();
        _visitorNoteAndWithdrawals();
        _checkTotals();
        _writeLedger();
    }

    function _readPrices() internal {
        assertLt(tr.minted(), tr.supplyCap(), "processor still sells transistors");
        transistorCost = tr.mintPrice() + tr.protocolFee();
        tapeoutFee = cpu.TAPEOUT_FEE();
        openFee = opener.FEE();
    }

    function _publishKeyAndDeploy() internal {
        vm.startPrank(owner, owner);
        // the demo site's TapeSend key (a throwaway value; on mainnet it is derived from a wallet signature)
        siteKey = keccak256("front-desk/session1/site-key");
        uint256 g = gasleft();
        hub.publishKey(address(cpu), siteId, 1, 0, siteKey, XLAYER_CHAIN_BIT);
        _gas("publish site key", g - gasleft(), 0);

        // desk deployed with the deploy script's own function, after its checks
        DeployDesk script = new DeployDesk();
        assertEq(script.check(owner, address(cpu), deskId), owner, "deploy check passes for the new desk circuit");
        g = gasleft();
        desk = script.deploy(owner, address(cpu), deskId, 2_000, POSTAGE, 60);
        uint256 exec = g - gasleft();
        // A real deploy is a creation transaction: its initcode (creation code plus 10 constructor words) is calldata,
        // which a CREATE from a contract does not pay. Upper bound: every byte at the non-zero price (16), the
        // EIP-3860 word cost (2 per word), and the creation surcharge (32,000) although the measured CREATE already
        // paid it.
        uint256 initcode = type(FrontDesk).creationCode.length + 10 * 32;
        uint256 creation = 32_000 + 16 * initcode + 2 * ((initcode + 31) / 32);
        deployGasAllowed = exec + creation + TX_ALLOWANCE;
        _gas("deploy desk", exec + creation, 0);
        assertEq(desk.owner(), owner);
        assertEq(desk.deskContainer(), deskContainer);

        g = gasleft();
        cpu.safeTransferFrom(owner, address(desk), deskId);
        _gas("hand the desk circuit to the desk", g - gasleft(), 0);
        assertEq(cpu.ownerOf(deskId), address(desk));
        vm.stopPrank();
    }

    function _switchOnAndConsent() internal {
        vm.startPrank(owner, owner);
        uint256 g = gasleft();
        site = desk.switchOn(address(cpu), siteId, POSTAGE);
        _gas("switch the demo site on", g - gasleft(), 0);

        // consent on record: one public TAP-10 message (kind 0x00) from the site's container to the desk's container
        bytes memory consent = bytes.concat(
            hex"54530200", bytes('{"v":1,"kind":"message","subject":"Front Desk","body":"This site takes notes through this desk."}')
        );
        bytes32 deskEndpoint = desk.deskEndpoint();
        uint256 deskInbox = hub.inboxCount(deskEndpoint);
        g = gasleft();
        hub.send(address(cpu), siteId, deskEndpoint, bytes32(0), consent);
        _gas("consent message site -> desk", g - gasleft(), 0);
        assertEq(hub.inboxCount(deskEndpoint), deskInbox + 1, "consent message in the desk's inbox");
        assertEq(hub.inboxAt(deskEndpoint, deskInbox).from, hub.accountOf(address(cpu), siteId));

        // the owner funds the visitor account with postage only (gas is counted in the ledger)
        (bool ok,) = visitor.call{value: 2 * POSTAGE}("");
        assertTrue(ok);
        _gas("fund the visitor account", 0, 0);
        vm.stopPrank();
    }

    function _visitorNoteAndWithdrawals() internal {
        // a wallet with no circuit sends a note of the K1 size (410 bytes; content is not sealed here, K1 checks that)
        bytes memory note = bytes.concat(hex"54530201", new bytes(406));
        uint256 inbox = hub.inboxCount(site);
        vm.prank(visitor, visitor);
        uint256 g = gasleft();
        desk.submit{value: POSTAGE}(site, bytes32(0), note, siteKey);
        _gas("note from the visitor", g - gasleft(), 0);
        assertEq(hub.inboxCount(site), inbox + 1, "note in the site's inbox");

        // the postage comes back: site share to the site holder, desk share to the desk owner (both the owner here)
        vm.startPrank(owner, owner);
        g = gasleft();
        desk.withdrawSite(site, payable(owner));
        desk.withdrawDesk(payable(owner));
        _gas("withdraw site and desk shares", g - gasleft(), 1);
        vm.stopPrank();
        assertEq(address(desk).balance, 0);
    }

    function _checkTotals() internal {
        // what left the owner's account: fees, plus what is still in the visitor account
        assertEq(CAP - owner.balance, feesPaid + visitor.balance, "only the read fees and the visitor's leftover postage left");
        assertEq(visitor.balance, POSTAGE, "the visitor keeps its unspent postage");
        gasCost = gasTotal * GAS_PRICE_CEILING;
        assertLe(feesPaid + gasCost + 2 * POSTAGE, CAP, "session 1 fits the approved cap");
    }

    function _writeLedger() internal {
        console.log("processor, transistors:", address(cpu), address(tr));
        console.log("per circuit (wei): transistor, tapeout:", transistorCost, tapeoutFee);
        console.log("  opening fee (wei):", openFee);
        console.log("fees for two circuits (wei):", feesPaid);
        console.log("transactions, gas allowed:", txCount, gasTotal);
        console.log("gas at 0.04 gwei (wei):", gasCost);
        console.log("total to fund (wei), fees + gas + two postages:", feesPaid + gasCost + 2 * POSTAGE);
        vm.serializeAddress(ledger, "processor", address(cpu));
        vm.serializeAddress(ledger, "transistors", address(tr));
        vm.serializeUint(ledger, "forkBlock", block.number);
        vm.serializeUint(ledger, "transistorCostWei", transistorCost);
        vm.serializeUint(ledger, "tapeoutFeeWei", tapeoutFee);
        vm.serializeUint(ledger, "openFeeWei", openFee);
        vm.serializeUint(ledger, "feesTwoCircuitsWei", feesPaid);
        vm.serializeUint(ledger, "transactions", txCount);
        vm.serializeUint(ledger, "gasAllowed", gasTotal);
        vm.serializeUint(ledger, "deployGasAllowed", deployGasAllowed);
        vm.serializeUint(ledger, "gasCostCeilingWei", gasCost);
        // the two parts of transistorCostWei, for the console journey: its step 1 buys both NAND transistors in one
        // call, 2 x mintPriceWei + protocolFeeWei (round 6); this rehearsal keeps one purchase per circuit
        vm.serializeUint(ledger, "mintPriceWei", tr.mintPrice());
        vm.serializeUint(ledger, "protocolFeeWei", tr.protocolFee());
        string memory json = vm.serializeUint(ledger, "totalToFundWei", feesPaid + gasCost + 2 * POSTAGE);
        vm.writeJson(json, "k1/out/session1.json");
    }

    /// Buys one NAND transistor, tapes out a one-NAND circuit and opens its container, as the owner. Each payment is
    /// exactly the fee read from the charging contract, and the owner's balance falls by exactly that much.
    function _fabricateAndOpen(string memory label) internal returns (uint256 id, address container) {
        uint256 nand = tr.NAND();
        vm.startPrank(owner, owner);
        uint256 before = owner.balance;
        uint256 g = gasleft();
        tr.mint{value: transistorCost}(nand, 1);
        _gas(string.concat(label, ": buy one NAND transistor"), g - gasleft(), 0);
        assertEq(tr.balanceOf(owner, nand), 1, "one transistor bought");
        assertEq(tr.owed(owner), 0, "exact payment, nothing over");

        g = gasleft();
        id = cpu.tapeout{value: tapeoutFee}(NETLIST, 0, 1);
        _gas(string.concat(label, ": tape out"), g - gasleft(), 0);
        assertEq(cpu.ownerOf(id), owner, "circuit minted to the owner");
        assertEq(tr.balanceOf(owner, nand), 0, "the transistor was burned");

        g = gasleft();
        opener.open{value: openFee}(address(cpu), id);
        _gas(string.concat(label, ": open the container"), g - gasleft(), 0);
        vm.stopPrank();

        IDeWebHub.KeyView memory v = hub.keyFor(address(cpu), id);
        assertTrue(v.opened, "container opened");
        assertEq(v.current, owner);
        container = v.container;
        assertEq(before - owner.balance, transistorCost + tapeoutFee + openFee, "paid exactly the read fees");
        feesPaid += transistorCost + tapeoutFee + openFee;
    }

    /// Records one owner or visitor transaction: execution gas plus the fixed allowance. `extra` counts further
    /// transactions made in the same measured block (each gets the allowance).
    function _gas(string memory step, uint256 execGas, uint256 extra) internal {
        uint256 allowed = execGas + TX_ALLOWANCE * (1 + extra);
        gasTotal += allowed;
        txCount += 1 + extra;
        console.log(step, execGas, allowed);
    }
}
