#!/usr/bin/env python3
"""Removal test for the desk. Each mutant takes one guard out of contracts/src/FrontDesk.sol (or weakens it); the
unit, attack, fuzz and invariant tests must then fail. A mutant that does not compile counts as an error, not as
caught. Runs in GitHub Actions only (mutants.yml), never on a key-bearing machine.

Not listed on purpose: moving `siteBalance[site] = 0` / `deskBalance = 0` after the payment alone. The lock on the
same function already stops the second payout, so no test can tell that change apart while the lock is there; the
combined mutant (lock removed and payment first) is listed and must be caught.
"""
import os
import pathlib
import subprocess
import sys

SRC = pathlib.Path("contracts/src/FrontDesk.sol")

# name, [(exact text, replacement), ...] and optionally the one test that must catch it; every exact text must occur
# exactly once in the source
MUTANTS = [
    ("switchOn: retired check", [(
        "        if (retired) revert DeskRetired();\n        if (!_genuine(circuits)) revert NotCPU();\n",
        "        if (!_genuine(circuits)) revert NotCPU();\n")]),
    ("switchOn: genuine processor check", [(
        "        if (!_genuine(circuits)) revert NotCPU();\n        ITapeSendHub.KeyView memory v = hub.keyFor(circuits, tokenId);\n",
        "        ITapeSendHub.KeyView memory v = hub.keyFor(circuits, tokenId);\n")]),
    ("switchOn: opened check", [("        if (!v.opened) revert NotOpened();\n", "")]),
    ("switchOn: hub holder half", [(
        "v.current != msg.sender || _holderOf(circuits, tokenId) != msg.sender",
        "_holderOf(circuits, tokenId) != msg.sender")]),
    ("switchOn: NFT holder half", [(
        "v.current != msg.sender || _holderOf(circuits, tokenId) != msg.sender",
        "v.current != msg.sender")]),
    ("switchOn: usable key check", [("        if (!v.usable) revert NoUsableKey();\n", "")]),
    ("switchOn: floor minimum", [("        if (floor < minPostage) revert PostageBelowMinimum(floor, minPostage);\n", "")]),
    ("switchOn: floor cap", [("        if (floor > MAX_POSTAGE) revert PostageTooHigh(floor, MAX_POSTAGE);\n", "")]),
    ("switchOn: bind once", [(
        "        if (bound.circuits != address(0) && (bound.circuits != circuits || bound.tokenId != tokenId)) {\n"
        "            revert SiteBound();\n        }\n", "")]),
    ("switchOn: lock", [(
        "function switchOn(address circuits, uint256 tokenId, uint256 floor) external locked returns",
        "function switchOn(address circuits, uint256 tokenId, uint256 floor) external returns")]),
    ("switchOff: holder check", [(
        "        Site storage s = _known(site);\n        if (_holderOf(s.circuits, s.tokenId) != msg.sender) revert NotSiteHolder();\n        s.on = false;",
        "        Site storage s = _known(site);\n        s.on = false;")]),
    ("switchOff: lock", [("function switchOff(bytes32 site) external locked {", "function switchOff(bytes32 site) external {")]),
    ("submit: retired check", [(
        "        if (retired) revert DeskRetired();\n        if (_holderOf(deskCircuits, deskTokenId) != address(this)) revert DeskNotReady();\n        Site storage s",
        "        if (_holderOf(deskCircuits, deskTokenId) != address(this)) revert DeskNotReady();\n        Site storage s")]),
    ("submit: desk holds its circuit", [(
        "        if (_holderOf(deskCircuits, deskTokenId) != address(this)) revert DeskNotReady();\n        Site storage s = _sites[site];",
        "        Site storage s = _sites[site];")]),
    ("submit: unknown site", [("        if (s.circuits == address(0)) revert UnknownSite();\n        if (!s.on)", "        if (!s.on)")]),
    ("submit: site on", [("        if (!s.on) revert SiteOff();\n", "")]),
    ("submit: holder unchanged", [("        if (_holderOf(s.circuits, s.tokenId) != s.holder) revert SiteHolderChanged();\n", "")]),
    ("submit: site key check", [("            if (!v.usable || v.key != siteKey) revert SiteKeyChanged();\n", "")]),
    ("submit: site key equality", [("!v.usable || v.key != siteKey", "!v.usable")]),
    ("submit: postage floor", [("        if (postage < s.floor) revert PostageTooLow(postage, s.floor);\n", "")]),
    ("submit: postage cap", [("        if (postage > MAX_POSTAGE) revert PostageTooHigh(postage, MAX_POSTAGE);\n", "")]),
    ("submit: rate limit", [(
        "            if (last != 0 && block.timestamp < last + rateInterval) revert RateLimited(last + rateInterval);\n", "")]),
    ("submit: duplicate check", [("        if (delivered[site][digest]) revert DuplicateNote();\n", "")]),
    ("submit: duplicate record", [("        delivered[site][digest] = true;\n", "")]),
    ("submit: rate record", [("        lastSentAt[msg.sender] = block.timestamp;\n", "")]),
    ("submit: hub.send removed", [(
        "inboxIndex = hub.send(deskCircuits, deskTokenId, site, ref, payload);", "inboxIndex = 0;")]),
    ("submit: desk share rounded up", [("postage * deskShareBps / BPS;", "(postage * deskShareBps + BPS - 1) / BPS;")]),
    ("submit: desk share not credited", [("        deskBalance += deskShare;\n", "")]),
    ("submit: lock", [("        payable\n        locked\n", "        payable\n")]),
    ("withdrawSite: holder check", [(
        "        Site storage s = _known(site);\n        if (_holderOf(s.circuits, s.tokenId) != msg.sender) revert NotSiteHolder();\n        if (to == address(0))",
        "        Site storage s = _known(site);\n        if (to == address(0))")]),
    ("withdrawSite: zero recipient", [(
        "        if (to == address(0)) revert ZeroAddress();\n        uint256 amount = siteBalance[site];",
        "        uint256 amount = siteBalance[site];")]),
    ("withdrawSite: lock", [(
        "function withdrawSite(bytes32 site, address payable to) external locked {",
        "function withdrawSite(bytes32 site, address payable to) external {")]),
    ("withdrawSite: lock removed and payment before zeroing", [
        ("function withdrawSite(bytes32 site, address payable to) external locked {",
         "function withdrawSite(bytes32 site, address payable to) external {"),
        ("        siteBalance[site] = 0;\n        emit SiteWithdrawn(site, msg.sender, to, amount);\n        _pay(to, amount);",
         "        emit SiteWithdrawn(site, msg.sender, to, amount);\n        _pay(to, amount);\n        siteBalance[site] = 0;")],
     "test_reentry_contractHolderPaidOnce"),
    ("withdrawDesk: owner only", [(
        "function withdrawDesk(address payable to) external onlyOwner locked {",
        "function withdrawDesk(address payable to) external locked {")]),
    ("withdrawDesk: lock", [(
        "function withdrawDesk(address payable to) external onlyOwner locked {",
        "function withdrawDesk(address payable to) external onlyOwner {")]),
    ("withdrawDesk: lock removed and payment before zeroing", [
        ("function withdrawDesk(address payable to) external onlyOwner locked {",
         "function withdrawDesk(address payable to) external onlyOwner {"),
        ("        deskBalance = 0;\n        emit DeskWithdrawn(to, amount);\n        _pay(to, amount);",
         "        emit DeskWithdrawn(to, amount);\n        _pay(to, amount);\n        deskBalance = 0;")],
     "test_reentry_contractOwnerPaidOnce"),
    ("retire: owner only", [("function retire(address to) external onlyOwner locked {", "function retire(address to) external locked {")]),
    ("retire: lock", [("function retire(address to) external onlyOwner locked {", "function retire(address to) external onlyOwner {")]),
    ("retire: once", [(
        "        if (retired) revert DeskRetired();\n        if (to == address(0)) revert ZeroAddress();\n        if (_holderOf",
        "        if (to == address(0)) revert ZeroAddress();\n        if (_holderOf")]),
    ("retire: flag not set", [("        retired = true;\n", "")]),
    ("onERC721Received: any NFT contract", [("msg.sender != deskCircuits || tokenId", "tokenId")]),
    ("onERC721Received: any token id", [("|| tokenId != deskTokenId ||", "||")]),
    ("onERC721Received: after retire", [("tokenId != deskTokenId || retired) revert WrongNFT();", "tokenId != deskTokenId) revert WrongNFT();")]),
    ("pay: failed transfer ignored", [("        if (!ok) revert TransferFailed();\n", "")]),
    ("constructor: zero hub", [(
        "hub_ == address(0) || owner_ == address(0) || deskCircuits_ == address(0)",
        "owner_ == address(0) || deskCircuits_ == address(0)")]),
    ("constructor: zero owner", [(
        "hub_ == address(0) || owner_ == address(0) || deskCircuits_ == address(0)",
        "hub_ == address(0) || deskCircuits_ == address(0)")]),
    ("constructor: zero desk circuits", [(
        "hub_ == address(0) || owner_ == address(0) || deskCircuits_ == address(0)",
        "hub_ == address(0) || owner_ == address(0)")]),
    ("constructor: hub has code", [("        if (hub_.code.length == 0) revert NotAContract();\n", "")]),
    ("constructor: minimum postage not zero", [(
        "minPostage_ == 0 || minPostage_ > MAX_POSTAGE", "minPostage_ > MAX_POSTAGE")]),
    ("constructor: minimum postage cap", [("minPostage_ == 0 || minPostage_ > MAX_POSTAGE", "minPostage_ == 0")]),
    ("constructor: interval cap", [(
        "        if (rateInterval_ > MAX_RATE_INTERVAL) revert IntervalTooLong(rateInterval_, MAX_RATE_INTERVAL);\n", "")]),
    ("constructor: share cap", [(
        "        if (deskShareBps_ > MAX_DESK_SHARE_BPS) revert ShareTooHigh(deskShareBps_, MAX_DESK_SHARE_BPS);\n", "")]),
    ("constructor: genuine desk circuit", [("        if (!_genuine(deskCircuits_)) revert NotCPU();\n", "")]),
    ("constructor: empty code prefix refused", [(
        "prefixLength_ == 0 || prefixLength_ > codeLength_", "prefixLength_ > codeLength_")]),
    ("constructor: code prefix within the code", [(
        "prefixLength_ == 0 || prefixLength_ > codeLength_", "prefixLength_ == 0")]),
    ("constructor: code length agrees with the hub", [(
        "        if (ITapeSendHub(hub_).circuitCodeLength() != codeLength_) revert CodeRuleMismatch();\n", "")]),
    ("constructor: prefix length agrees with the hub", [(
        "        if (ITapeSendHub(hub_).circuitCodePrefixLength() != prefixLength_) revert CodeRuleMismatch();\n", "")]),
    ("constructor: prefix hash agrees with the hub", [(
        "        if (ITapeSendHub(hub_).circuitCodePrefix() != prefixHash_) revert CodeRuleMismatch();\n", "")]),
    ("constructor: rule getters not read", [
        ("        if (ITapeSendHub(hub_).circuitCodeLength() != codeLength_) revert CodeRuleMismatch();\n", ""),
        ("        if (ITapeSendHub(hub_).circuitCodePrefixLength() != prefixLength_) revert CodeRuleMismatch();\n", ""),
        ("        if (ITapeSendHub(hub_).circuitCodePrefix() != prefixHash_) revert CodeRuleMismatch();\n", "")],
     "test_constructor_refusesHubWithoutRuleGetters"),
    ("genuine: code length", [("        if (circuits.code.length != circuitCodeLength) return false;\n", "")]),
    ("genuine: code prefix hash", [("        if (_codePrefixHash(circuits) != circuitCodePrefix) return false;\n", "")]),
    ("genuine: whole code hashed instead of the prefix", [(
        "        uint256 n = circuitCodePrefixLength;\n", "        uint256 n = circuitCodeLength;\n")]),
    ("genuine: factory registration", [(
        "        return IProcessorFactory(hub.factory()).isCPU(circuits);", "        return true;")]),
]

TEST = ["forge", "test", "--no-match-path", "contracts/test/fork/*", "--fail-fast"]


def run(cmd):
    return subprocess.run(cmd, capture_output=True, text=True)


def main():
    original = SRC.read_text(encoding="utf-8")
    base = run(TEST)
    if base.returncode != 0:
        print(base.stdout[-4000:], base.stderr[-2000:])
        sys.exit("the unmutated desk does not pass its tests; mutants would prove nothing")
    caught, survived, broken = [], [], []
    for name, edits, *only in MUTANTS:
        src = original
        for old, new in edits:
            n = src.count(old)
            if n != 1:
                sys.exit(f"mutant '{name}': expected text found {n} times; update ci/mutants.py")
            src = src.replace(old, new)
        SRC.write_text(src, encoding="utf-8")
        try:
            if run(["forge", "build"]).returncode != 0:
                broken.append(name)
                print(f"BROKEN   {name} (does not compile)")
                continue
            r = run(TEST + (["--match-test", only[0]] if only else []))
            if r.returncode != 0:
                failed = [l.strip() for l in r.stdout.splitlines() if l.strip().startswith("[FAIL")]
                caught.append(name)
                print(f"CAUGHT   {name}: {failed[0] if failed else 'tests failed'}" + (f" (only {only[0]} run)" if only else ""))
            else:
                survived.append(name)
                print(f"SURVIVED {name}")
        finally:
            SRC.write_text(original, encoding="utf-8")
    summary = f"mutants: {len(MUTANTS)}, caught {len(caught)}, survived {len(survived)}, broken {len(broken)}"
    print(summary)
    if os.environ.get("GITHUB_STEP_SUMMARY"):
        with open(os.environ["GITHUB_STEP_SUMMARY"], "a", encoding="utf-8") as f:
            f.write(f"## Removal test\n\n{summary}\n")
            for n in survived:
                f.write(f"- survived: {n}\n")
            for n in broken:
                f.write(f"- does not compile: {n}\n")
    if survived or broken:
        sys.exit(1)


if __name__ == "__main__":
    main()
