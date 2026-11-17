// SPDX-License-Identifier: MIT
pragma solidity 0.8.28;

import {Script, console} from "forge-std/Script.sol";
import {FrontDesk} from "../src/FrontDesk.sol";

/// @notice Deploys one FrontDesk on X Layer mainnet. The deployer only pays gas: the operator is DESK_OWNER.
///         After deployment the holder of the desk circuit sends it to the desk with safeTransferFrom
///         (a separate signature in the holder's wallet).
contract DeployDesk is Script {
    /// TapeSend / DeWEB hub proxy on X Layer (chain 196).
    address public constant HUB = 0xe61A9C7213a6Aa616C246a2B569e555B417b25ee;

    function deploy(
        address owner,
        address circuits,
        uint256 tokenId,
        uint256 deskShareBps,
        uint256 minPostage,
        uint256 rateInterval
    ) public returns (FrontDesk) {
        return new FrontDesk(HUB, owner, circuits, tokenId, deskShareBps, minPostage, rateInterval);
    }

    function run() external returns (FrontDesk desk) {
        require(block.chainid == 196, "X Layer mainnet only");
        address owner = vm.envAddress("DESK_OWNER");
        address circuits = vm.envAddress("DESK_CIRCUITS");
        uint256 tokenId = vm.envUint("DESK_TOKEN_ID");
        uint256 bps = vm.envUint("DESK_SHARE_BPS");
        uint256 minPostage = vm.envUint("MIN_POSTAGE_WEI");
        uint256 interval = vm.envUint("RATE_INTERVAL_SECONDS");
        vm.startBroadcast();
        desk = deploy(owner, circuits, tokenId, bps, minPostage, interval);
        vm.stopBroadcast();
        console.log("desk", address(desk));
        console.log("desk container", desk.deskContainer());
    }
}
