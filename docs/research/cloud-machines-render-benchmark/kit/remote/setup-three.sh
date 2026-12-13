#!/usr/bin/env bash
set -euo pipefail
start=$SECONDS
NODE=v26.15.0
if ! command -v node >/dev/null; then  # use the image's Node when there is one
  curl -fsSL -o node.tar.xz https://nodejs.org/dist/$NODE/node-$NODE-linux-x64.tar.xz
  echo "8cca2e7a67e8e7d21ba7929638b18c5ad1c77a3229c1105b687dd1522b7c3fc6  node.tar.xz" | sha256sum -c --quiet
  rm -rf node-app && mkdir node-app && tar -xf node.tar.xz -C node-app --strip-components=1 && rm node.tar.xz
  export PATH="$PWD/node-app/bin:$PATH"
fi
cd three
curl -fsSL -o LittlestTokyo.glb https://raw.githubusercontent.com/mrdoob/three.js/r187/examples/models/gltf/LittlestTokyo.glb
echo "8375c2aa6808e28ad1cb9c0d43e1513f57ffd7865244bf66bbbd5bb0e907e06d  LittlestTokyo.glb" | sha256sum -c --quiet
npm install --no-audit --no-fund --loglevel=error
SUDO=""; [ "$(id -u)" -ne 0 ] && SUDO="sudo env PATH=$PATH"
$SUDO npx playwright install-deps chromium >/dev/null
npx playwright install chromium >/dev/null
echo "setup-three: $((SECONDS - start)) s"
