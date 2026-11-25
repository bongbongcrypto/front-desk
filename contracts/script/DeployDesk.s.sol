// SPDX-License-Identifier: MIT
pragma solidity 0.8.28;

import {Script, console} from "forge-std/Script.sol";
import {FrontDesk, ITapeSendHub} from "../src/FrontDesk.sol";

/// @notice Deploys one FrontDesk on X Layer mainnet. The deployer only pays gas: the operator is DESK_OWNER.
///         After deployment the holder of the desk circuit reads `owner()` on the explorer, then sends the circuit
///         to the desk with safeTransferFrom (a separate signature in the holder's wallet).
contract DeployDesk is Script {
    /// TapeSend / DeWEB hub proxy on X Layer (chain 196).
    address public constant HUB = 0xe61A9C7213a6Aa616C246a2B569e555B417b25ee;
    /// The hub implementation this build and K1 were checked against (ERC-1967 slot of the proxy).
    address public constant HUB_IMPLEMENTATION = 0xf6b86f44bD039bACc8D3670971D556202d579261;
    /// That implementation's processor code rule, read from its getters on 2026-11-25: runtime code of 295 bytes
    /// whose first 242 bytes (everything before the compiler metadata) hash to CIRCUIT_CODE_PREFIX. The desk's
    /// constructor checks these values against the hub again and keeps them as immutables.
    uint256 public constant CIRCUIT_CODE_LENGTH = 295;
    uint256 public constant CIRCUIT_CODE_PREFIX_LENGTH = 242;
    bytes32 public constant CIRCUIT_CODE_PREFIX = 0xf5c0b3bfe077f68ecc401f4a93a1ad3dcb509597dd58981e2a0c662f0f29dc6c;
    bytes32 public constant IMPL_SLOT = 0x360894a13ba1a3210667c828492db98dca3e2076cc3735a920a3ca505d382bbc;

    function deploy(
        address owner,
        address circuits,
        uint256 tokenId,
        uint256 deskShareBps,
        uint256 minPostage,
        uint256 rateInterval
    ) public returns (FrontDesk) {
        return new FrontDesk(
            HUB,
            owner,
            circuits,
            tokenId,
            deskShareBps,
            minPostage,
            rateInterval,
            CIRCUIT_CODE_LENGTH,
            CIRCUIT_CODE_PREFIX_LENGTH,
            CIRCUIT_CODE_PREFIX
        );
    }

    /// @notice What must hold before any gas is spent: the hub runs the checked implementation with the pinned
    ///         processor code rule, and the desk circuit exists and has an opened container. Returns the circuit's
    ///         current holder (who must hand it over).
    function check(address owner, address circuits, uint256 tokenId) public view returns (address holder) {
        require(owner != address(0), "desk owner is zero");
        require(
            address(uint160(uint256(vm.load(HUB, IMPL_SLOT)))) == HUB_IMPLEMENTATION,
            "hub implementation is not the one this build was checked against"
        );
        require(
            ITapeSendHub(HUB).circuitCodeLength() == CIRCUIT_CODE_LENGTH
                && ITapeSendHub(HUB).circuitCodePrefixLength() == CIRCUIT_CODE_PREFIX_LENGTH
                && ITapeSendHub(HUB).circuitCodePrefix() == CIRCUIT_CODE_PREFIX,
            "hub processor code rule is not the one this build was checked against"
        );
        ITapeSendHub.KeyView memory v = ITapeSendHub(HUB).keyFor(circuits, tokenId);
        require(v.current != address(0), "desk circuit token does not exist");
        require(v.opened, "desk circuit container is not opened");
        holder = v.current;
    }

    function run() external returns (FrontDesk desk) {
        require(block.chainid == 196, "X Layer mainnet only");
        address owner = vm.envAddress("DESK_OWNER");
        address circuits = vm.envAddress("DESK_CIRCUITS");
        uint256 tokenId = vm.envUint("DESK_TOKEN_ID");
        uint256 bps = vm.envUint("DESK_SHARE_BPS");
        uint256 minPostage = vm.envUint("MIN_POSTAGE_WEI");
        uint256 interval = vm.envUint("RATE_INTERVAL_SECONDS");
        address holder = check(owner, circuits, tokenId);
        vm.startBroadcast();
        desk = deploy(owner, circuits, tokenId, bps, minPostage, interval);
        vm.stopBroadcast();
        require(desk.owner() == owner, "deployed desk has another owner");
        require(desk.deskContainer() == ITapeSendHub(HUB).accountOf(circuits, tokenId), "desk container differs");
        console.log("desk", address(desk));
        console.log("desk owner", desk.owner());
        console.log("desk container", desk.deskContainer());
        console.log("desk circuit holder, who sends it to the desk", holder);
    }
}
