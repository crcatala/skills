#!/usr/bin/env bash
# Baku 0.6.0 through its signed installer. The installer itself is pinned to the copy reviewed in
# December 2026; a changed installer stops here until someone reads the new one.
set -euo pipefail
start=$SECONDS
curl -fsSL -o baku-install.sh https://anoma.ly/release/baku/cli/stable/install
echo "7c192c89b04358efd33bfaaa131deefee0cec7ca9c8aee64cc4dd294784459f8  baku-install.sh" | sha256sum -c --quiet
BAKU_INSTALL_VERSION=0.6.0 sh ./baku-install.sh | tail -2
export PATH="$HOME/.local/bin:$PATH"
ba --version
echo "setup-baku install: $((SECONDS - start)) s"
