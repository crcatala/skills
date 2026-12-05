#!/usr/bin/env bash
# Runs INSIDE a fresh boat sandbox (as `user`, passwordless sudo) to build the
# `renovate-base` saved snapshot. Driven by remote-execution-base-image.sh.
# Phase 1 of docs/plans/remote-execution-boat.md.
#
# Everything installed here must survive a snapshot: /home/user, /etc, /usr,
# /opt and folders at /. Not saved: ~/.cache (except ms-playwright), /tmp,
# /var/cache, running processes.
set -euxo pipefail
export DEBIAN_FRONTEND=noninteractive

NODE_VERSIONS="${NODE_VERSIONS:-22 24 26 26.13.1}"
NODE_DEFAULT="${NODE_DEFAULT:-24}"
RUBY_VERSIONS="${RUBY_VERSIONS:-4.0.10}"
PYTHON_VERSIONS="${PYTHON_VERSIONS:-3.12 3.13}"
PYTHON_DEFAULT="${PYTHON_DEFAULT:-3.13}"
AGENT_BROWSER_VERSION="${AGENT_BROWSER_VERSION:-0.38.1}"

# --- System packages: build toolchain for native gems/modules, DB client libs -
sudo apt-get update -q
sudo apt-get install -y -q --no-install-recommends \
  build-essential pkg-config autoconf bison \
  libssl-dev libyaml-dev zlib1g-dev libffi-dev libreadline-dev libgmp-dev \
  libsqlite3-dev sqlite3 libpq-dev \
  jq ripgrep unzip xz-utils ca-certificates curl git
sudo apt-get clean

# --- Environment for every login shell (boat exec runs `bash -lc`) ------------
sudo tee /etc/profile.d/rud-base.sh >/dev/null <<'EOF'
# renovate-update-dependencies base image
export PATH="$HOME/.local/bin:$HOME/.local/share/mise/shims:$PATH"
export MISE_YES=1
export MISE_TRUSTED_CONFIG_PATHS="$HOME"
export COREPACK_ENABLE_DOWNLOAD_PROMPT=0
export AGENT_BROWSER_EXECUTABLE_PATH=/usr/bin/google-chrome
EOF
# No CI=1 here: commands must behave as they do on the host, where CI is unset
# (a repo's test setup may demand origin/<base> when CI is set).
# shellcheck disable=SC1091
. /etc/profile.d/rud-base.sh

# --- mise and runtimes ---------------------------------------------------------
curl -fsSL https://mise.run | sh
mise --version
mise settings set idiomatic_version_file_enable_tools node,ruby,python
mise settings set not_found_auto_install true

for v in $NODE_VERSIONS; do mise install "node@$v"; done
mise use -g "node@$NODE_DEFAULT"
for v in $PYTHON_VERSIONS; do mise install "python@$v"; done
mise use -g "python@$PYTHON_DEFAULT"
mise use -g uv@latest
for v in $RUBY_VERSIONS; do mise install "ruby@$v"; done

# --- JS tooling that is independent of the project's Node version ------------
mise use -g npm:corepack@latest
corepack enable --install-directory "$HOME/.local/bin"
mise use -g "npm:agent-browser@$AGENT_BROWSER_VERSION"

# --- Playwright system libraries (browsers themselves are per-project) -------
# root has no mise config, so call the resolved npx directly instead of the shim.
NPX="$(mise which npx)"
sudo env "PATH=$(dirname "$NPX"):/usr/sbin:/usr/bin:/sbin:/bin" "$NPX" -y playwright@latest install-deps chromium
sudo apt-get clean

# --- Smoke check, kept in the image ------------------------------------------
mkdir -p "$HOME/.local/bin"
cat > "$HOME/.local/bin/rud-base-check" <<'EOF'
#!/usr/bin/env bash
# Prints tool versions as JSON lines and drives the browser once.
set -u
v() {
  local out rc
  out=$("$@" 2>&1); rc=$?
  out=$(printf '%s' "$out" | head -1 | tr -d '"\\')
  if [ $rc -eq 0 ]; then printf '{"tool":"%s","ok":true,"version":"%s"}\n' "$*" "$out"
  else printf '{"tool":"%s","ok":false,"error":"%s"}\n' "$*" "$out"; fi
}
v mise --version
for n in $(mise ls --installed node --json 2>/dev/null | jq -r '.[].version'); do v mise exec "node@$n" -- node --version; done
v node --version
v npm --version
v corepack --version
v bun --version
for r in $(mise ls --installed ruby --json 2>/dev/null | jq -r '.[].version'); do v mise exec "ruby@$r" -- ruby --version; done
v python --version
v uv --version
if [ -z "${CI:-}" ]; then echo '{"tool":"no-CI-env","ok":true}'; else echo '{"tool":"no-CI-env","ok":false,"error":"CI is set in login shells"}'; fi
v agent-browser --version
v google-chrome --version
v docker --version
v gh --version
html='data:text/html,<title>rud-base</title><h1>ok</h1>'
if agent-browser open "$html" >/dev/null 2>&1 && [ "$(agent-browser get title 2>/dev/null)" = "rud-base" ]; then
  echo '{"tool":"browser","ok":true}'
else
  echo '{"tool":"browser","ok":false}'
fi
agent-browser close --all >/dev/null 2>&1 || true
EOF
chmod +x "$HOME/.local/bin/rud-base-check"

# --- Image metadata ----------------------------------------------------------
jq -n \
  --arg built "$(date -u +%Y-%m-%dT%H:%M:%SZ)" \
  --arg mise "$(mise --version | head -1)" \
  --arg node "$NODE_VERSIONS" --arg ruby "$RUBY_VERSIONS" --arg python "$PYTHON_VERSIONS" \
  --arg agent_browser "$AGENT_BROWSER_VERSION" \
  '{image:"renovate-base", schema:1, built:$built, mise:$mise, node:$node, ruby:$ruby, python:$python, agent_browser:$agent_browser}' \
  > "$HOME/.rud-base.json"

# --- Leave nothing behind that a template should not carry --------------------
npm cache clean --force >/dev/null 2>&1 || true
rm -rf "$HOME/.npm/_logs" "$HOME/.bash_history"
sudo rm -rf /tmp/* /var/tmp/* 2>/dev/null || true
echo PROVISION_OK
