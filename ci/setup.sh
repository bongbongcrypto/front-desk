#!/usr/bin/env bash
# Installs the pinned toolchain inside GitHub Actions. Every download is checked against a sha256 published by its
# maker, and every git dependency against a pinned commit. Never run on a key-bearing machine.
set -euo pipefail

NODE_VERSION=v22.23.5
NODE_SHA256=cdeb8670a0c81f51b4dc4ac61919f9b1ad917b304bf8221eb939570663d240f8 # nodejs.org/dist/v22.23.5/SHASUMS256.txt
FOUNDRY_VERSION=v1.9.0
FOUNDRY_SHA256=8d17599b42e3139f1a9c171be3798c4ed8e743ae17b84cc3435e57bf2a51ae99 # release file foundry_v1.9.0_linux_amd64.sha256
SOLC_VERSION=0.8.28
SOLC_BUILD=solc-linux-amd64-v0.8.28+commit.7893614a
SOLC_SHA256=9a0fb7e0db2c0641dbae1c5cc645dc686820c83af516226abb1c0a2f76636f25 # binaries.soliditylang.org/linux-amd64/list.json
FORGE_STD_COMMIT=f3dae6e6ee381f25eb6a246f7da9b85c91a68219 # forge-std v1.17.0
TAPEKIT_COMMIT=37c617e7e332787c8a32a81e4d7d05a28a06c156 # TapeOutProtocol/TapeKit, 2026-10-22

WS="${GITHUB_WORKSPACE:?}"
TOOLS="${RUNNER_TEMP:?}/tools"
mkdir -p "$TOOLS/bin"

fetch() { # url, output, sha256
  curl -sSfL --retry 3 --retry-delay 2 -o "$2" "$1"
  echo "$3  $2" | sha256sum -c --quiet -
}

git_pin() { # url, dir, commit
  rm -rf "$2"
  git init -q "$2"
  git -C "$2" fetch -q --depth 1 "$1" "$3"
  git -C "$2" checkout -q FETCH_HEAD
  test "$(git -C "$2" rev-parse HEAD)" = "$3"
}

want="${1:-all}"

if [[ "$want" == all || "$want" == *node* ]]; then
  fetch "https://nodejs.org/dist/$NODE_VERSION/node-$NODE_VERSION-linux-x64.tar.xz" "$TOOLS/node.tar.xz" "$NODE_SHA256"
  tar -xJf "$TOOLS/node.tar.xz" -C "$TOOLS"
  echo "$TOOLS/node-$NODE_VERSION-linux-x64/bin" >> "$GITHUB_PATH"
  export PATH="$TOOLS/node-$NODE_VERSION-linux-x64/bin:$PATH"
  node --version
fi

if [[ "$want" == all || "$want" == *foundry* ]]; then
  fetch "https://github.com/foundry-rs/foundry/releases/download/$FOUNDRY_VERSION/foundry_${FOUNDRY_VERSION}_linux_amd64.tar.gz" \
    "$TOOLS/foundry.tar.gz" "$FOUNDRY_SHA256"
  tar -xzf "$TOOLS/foundry.tar.gz" -C "$TOOLS/bin"
  fetch "https://binaries.soliditylang.org/linux-amd64/$SOLC_BUILD" "$TOOLS/bin/solc-$SOLC_VERSION" "$SOLC_SHA256"
  chmod +x "$TOOLS/bin/solc-$SOLC_VERSION"
  echo "$TOOLS/bin" >> "$GITHUB_PATH"
  # Forge uses this compiler and never downloads one itself.
  echo "FOUNDRY_SOLC=$TOOLS/bin/solc-$SOLC_VERSION" >> "$GITHUB_ENV"
  echo "FOUNDRY_OFFLINE=true" >> "$GITHUB_ENV"
  "$TOOLS/bin/forge" --version
  "$TOOLS/bin/solc-$SOLC_VERSION" --version | tail -1
  git_pin https://github.com/foundry-rs/forge-std "$WS/contracts/lib/forge-std" "$FORGE_STD_COMMIT"
fi

if [[ "$want" == all || "$want" == *tapekit* ]]; then
  # Reference TAP-10 module. It imports ../../../kernel/src, so the whole repository is checked out at the pin.
  git_pin https://github.com/TapeOutProtocol/TapeKit "$WS/lib/tapekit" "$TAPEKIT_COMMIT"
  (cd "$WS/lib/tapekit/send/module" && npm ci --ignore-scripts --no-audit --no-fund --loglevel=error)
fi

if [[ "$want" == all || "$want" == *web* ]]; then
  (cd "$WS/web" && npm ci --ignore-scripts --no-audit --no-fund --loglevel=error)
fi
