#!/usr/bin/env bash
# Stock Blender 5.3.1, plus the prepared 1080p Classroom file every 5.3 variant renders.
set -euo pipefail
start=$SECONDS
curl -fsSL -o blender53.tar.xz https://download.blender.org/release/Blender5.3/blender-5.3.1-linux-x64.tar.xz
echo "32949925325bb85ee4273ea4c05841aa7abad81c5549c1543409f6824bc182fe  blender53.tar.xz" | sha256sum -c --quiet
rm -rf blender53 && mkdir blender53 && tar -xf blender53.tar.xz -C blender53 --strip-components=1 && rm blender53.tar.xz
[ -d classroom ] || { curl -fsSL -o classroom.zip https://download.blender.org/demo/test/classroom.zip &&
  echo "0f0ecc58d45f12b2f4272a53e2d8e69135518e16e956b118f10c20d8dcfdf5e6  classroom.zip" | sha256sum -c --quiet && unzip -q classroom.zip && rm classroom.zip; }
./blender53/blender -b classroom/classroom.blend --python blender/bench.py \
  --python-expr "import bpy; bpy.ops.wm.save_as_mainfile(filepath='$PWD/classroom/classroom-1080.blend')" -- 1080 16 \
  | grep -E 'bench:|Saved|Error' || true
test -f classroom/classroom-1080.blend
./blender53/blender --version | head -1
echo "setup-blender53: $((SECONDS - start)) s"
