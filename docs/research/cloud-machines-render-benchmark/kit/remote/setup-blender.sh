#!/usr/bin/env bash
set -euo pipefail
start=$SECONDS
V=4.5.17
curl -fsSL -o blender.tar.xz https://download.blender.org/release/Blender4.5/blender-$V-linux-x64.tar.xz
echo "b7d09d1aa7c346fed1e56390e815dbf1589d47324734fbad9e2007fe75ca0b8d  blender.tar.xz" | sha256sum -c --quiet
rm -rf blender-app && mkdir blender-app && tar -xf blender.tar.xz -C blender-app --strip-components=1 && rm blender.tar.xz
curl -fsSL -o classroom.zip https://download.blender.org/demo/test/classroom.zip
echo "0f0ecc58d45f12b2f4272a53e2d8e69135518e16e956b118f10c20d8dcfdf5e6  classroom.zip" | sha256sum -c --quiet
rm -rf classroom && unzip -q classroom.zip && rm classroom.zip
./blender-app/blender --version | head -1
echo "setup-blender: $((SECONDS - start)) s"
