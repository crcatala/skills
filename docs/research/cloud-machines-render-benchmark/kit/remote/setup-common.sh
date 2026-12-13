#!/usr/bin/env bash
# System packages for all three renderers. Prints its own duration.
set -euo pipefail
start=$SECONDS
SUDO=""; [ "$(id -u)" -ne 0 ] && SUDO="sudo"
export DEBIAN_FRONTEND=noninteractive
$SUDO apt-get update -qq
$SUDO apt-get install -y -qq --no-install-recommends python3 g++ libzstd1 xz-utils unzip curl ca-certificates \
  zstd libx11-6 libxext6 libxi6 libxxf86vm1 libxfixes3 libxrender1 libgl1 libegl1 libxkbcommon0 libsm6 libice6 >/dev/null
echo "setup-common: $((SECONDS - start)) s"
