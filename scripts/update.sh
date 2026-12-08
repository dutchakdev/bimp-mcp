#!/usr/bin/env bash
# Install or update bimp-mcp from GitHub Releases (macOS and Ubuntu).
#
#   curl -fsSL https://raw.githubusercontent.com/dutchakdev/bimp-mcp/main/scripts/update.sh | bash
#   curl -fsSL https://raw.githubusercontent.com/dutchakdev/bimp-mcp/main/scripts/update.sh | bash -s -- v0.7.0
#   scripts/update.sh [vX.Y.Z]          # from a checkout; default is the latest release
#
# Each version is installed into $BIMP_MCP_HOME/versions/<version>, and
# $BIMP_MCP_HOME/current points at the active one. Point your MCP client at
#   $BIMP_MCP_HOME/current/node_modules/bimp-mcp/dist/index.js
# once; later updates only move the link. No sudo, no git, no build step.
#
# Env:
#   BIMP_MCP_HOME     install root (default: ~/.local/share/bimp-mcp)
#   BIMP_MCP_TARBALL  install this local .tgz instead of downloading (testing)
#   BIMP_MCP_KEEP     how many installed versions to keep (default: 3)
set -euo pipefail

REPO="dutchakdev/bimp-mcp"
ROOT="${BIMP_MCP_HOME:-$HOME/.local/share/bimp-mcp}"
KEEP="${BIMP_MCP_KEEP:-3}"
WANT="${1:-latest}"

die() { echo "bimp-mcp update: $*" >&2; exit 1; }

command -v node >/dev/null 2>&1 || die "Node.js 20+ is required. macOS: brew install node. Ubuntu: https://github.com/nodesource/distributions or nvm."
command -v npm >/dev/null 2>&1 || die "npm is required (it ships with Node.js)."
command -v curl >/dev/null 2>&1 || die "curl is required. Ubuntu: sudo apt-get install -y curl"
node_major="$(node -p 'process.versions.node.split(".")[0]')"
[ "$node_major" -ge 20 ] || die "Node.js 20+ is required, found $(node -v)."

tmp="$(mktemp -d)"
trap 'rm -rf "$tmp"' EXIT

# 1. Get the release tarball.
if [ -n "${BIMP_MCP_TARBALL:-}" ]; then
  tgz="$BIMP_MCP_TARBALL"
  [ -f "$tgz" ] || die "BIMP_MCP_TARBALL not found: $tgz"
else
  if [ "$WANT" = "latest" ]; then
    api="https://api.github.com/repos/$REPO/releases/latest"
  else
    api="https://api.github.com/repos/$REPO/releases/tags/v${WANT#v}"
  fi
  url="$(curl -fsSL -H 'Accept: application/vnd.github+json' "$api" \
    | grep -o '"browser_download_url": *"[^"]*\.tgz"' | head -n 1 \
    | sed 's/.*"\(https:[^"]*\)"$/\1/')" || true
  [ -n "${url:-}" ] || die "no .tgz asset found for release '$WANT' (see https://github.com/$REPO/releases)"
  tgz="$tmp/${url##*/}"
  echo "Downloading ${url##*/}"
  curl -fsSL -o "$tgz" "$url"
fi

version="$(tar -xzOf "$tgz" package/package.json | node -e 'let s="";process.stdin.on("data",d=>s+=d).on("end",()=>console.log(JSON.parse(s).version))')"
[ -n "$version" ] || die "cannot read the version from $tgz"

# 2. Install into a versioned directory (a fresh one each time, so a failed
#    install never touches the active version).
dest="$ROOT/versions/$version"
rm -rf "$dest.partial"
mkdir -p "$dest.partial"
cp "$tgz" "$dest.partial/bimp-mcp-$version.tgz"
echo "Installing bimp-mcp $version into $dest"
( cd "$dest.partial" \
  && npm init -y >/dev/null \
  && npm install --omit=dev --no-audit --no-fund --loglevel=error "./bimp-mcp-$version.tgz" >/dev/null ) \
  || die "npm install failed; the active version is unchanged"
entry_partial="$dest.partial/node_modules/bimp-mcp/dist/index.js"
[ -f "$entry_partial" ] || die "installed package has no dist/index.js; the active version is unchanged"

# 3. Check that the installed server starts and answers an MCP handshake
#    (no credentials needed: tools are listed without calling BIMP).
check="$(node - "$entry_partial" <<'JS'
const { spawn } = require("node:child_process");
const child = spawn(process.execPath, [process.argv[2]], {
  stdio: ["pipe", "pipe", "ignore"],
  env: { PATH: process.env.PATH, HOME: process.env.HOME },
});
let buf = "";
const done = (msg, code) => { console.log(msg); child.kill(); process.exit(code); };
setTimeout(() => done("timeout waiting for the MCP handshake", 1), 15000);
child.stdout.on("data", (d) => {
  buf += d;
  for (const line of buf.split("\n")) {
    try {
      const m = JSON.parse(line);
      if (m.id === 2) done(`ok ${m.result.tools.length} tools`, 0);
    } catch {}
  }
});
const send = (m) => child.stdin.write(JSON.stringify(m) + "\n");
send({ jsonrpc: "2.0", id: 1, method: "initialize",
  params: { protocolVersion: "2025-06-18", capabilities: {}, clientInfo: { name: "bimp-mcp-update", version: "1" } } });
send({ jsonrpc: "2.0", method: "notifications/initialized" });
send({ jsonrpc: "2.0", id: 2, method: "tools/list" });
JS
)" || die "the new version did not start ($check); the active version is unchanged"

# 4. Activate: swap the versioned directory in, then move the link.
previous="$(cd "$ROOT/current/node_modules/bimp-mcp" 2>/dev/null && node -p 'require("./package.json").version' 2>/dev/null || echo none)"
rm -rf "$dest"
mv "$dest.partial" "$dest"
ln -sfn "versions/$version" "$ROOT/current"

# 5. Drop leftovers of interrupted installs, then keep only the newest $KEEP
#    versions (never the active one). Directory names are semver versions.
rm -rf "$ROOT"/versions/*.partial
# shellcheck disable=SC2012
( cd "$ROOT/versions" && ls -1t | tail -n +"$((KEEP + 1))" | while read -r old; do
    [ "$old" = "$version" ] || rm -rf "./$old"
  done )

entry="$ROOT/current/node_modules/bimp-mcp/dist/index.js"
echo "bimp-mcp $previous -> $version (handshake: $check)"
echo
echo "MCP entry point (stable across updates):"
echo "  node $entry"
echo
if [ "$previous" = "none" ]; then
  echo "Register it once in Claude Code (service auth shown; see README for direct auth)."
  echo "If bimp is already registered elsewhere (e.g. a git checkout), run 'claude mcp remove bimp -s user' first."
  echo "  claude mcp add bimp -s user -t stdio \\"
  echo "    -e BIMP_AUTH_PROVIDER=service -e BIMP_AUTH_URL=https://platform.hey.ua/bimp-auth -e BIMP_AUTH_KEY=<key> \\"
  echo "    -- node $entry"
else
  echo "If your MCP client already points at the path above, restart it to load $version"
  echo "(Claude Code: /mcp -> bimp -> Reconnect). Roll back: ln -sfn versions/$previous $ROOT/current"
fi
