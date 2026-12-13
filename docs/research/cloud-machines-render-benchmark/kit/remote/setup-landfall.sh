#!/usr/bin/env bash
set -euo pipefail
start=$SECONDS
curl -fsSL -o landfall.zip https://boat.dev/blog/cpu-vs-gpu-rendering/landfall.zip
echo "273cb37aea57ebb7c32b7df7fc74777e7158d0ac8fca855db3c40199dec3cbc0  landfall.zip" | sha256sum -c --quiet
rm -rf Landfall && unzip -q landfall.zip && rm landfall.zip
(cd Landfall && sha256sum -c --quiet SHA256SUMS && python3 prepare.py v13/cpu >/dev/null)
echo "setup-landfall: $((SECONDS - start)) s"
