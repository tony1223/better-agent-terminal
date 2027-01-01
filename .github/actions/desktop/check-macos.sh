#!/usr/bin/env bash
set -euo pipefail

case "$BAT_RELEASE_ARCH" in
  x64) cpu=x86_64; runtime=darwin-x86_64 ;;
  arm64) cpu=arm64; runtime=darwin-aarch64 ;;
  *) exit 1 ;;
esac

contents="$BAT_RELEASE_DIR/bundle/macos/BetterAgentTerminal.app/Contents"
resources="$contents/Resources"
# Check the packaged files, including restored caches, before publishing.
lipo "$contents/MacOS/BetterAgentTerminal" -verify_arch "$cpu"
lipo "$contents/MacOS/bat-server" -verify_arch "$cpu"
test "$(cat "$resources/bundle-mode.txt")" = "$BAT_BUNDLE_MODE"
if [ "$BAT_BUNDLE_MODE" = lightweight ]; then
  test ! -e "$resources/node-runtime"
  test ! -e "$resources/codex-runtime"
  test ! -e "$resources/node-sidecar/node_modules"
else
  lipo "$resources/node-runtime/$runtime/bin/node" -verify_arch "$cpu"
  lipo "$resources/node-sidecar/node_modules/@anthropic-ai/claude-agent-sdk-darwin-$BAT_RELEASE_ARCH/claude" -verify_arch "$cpu"
  for executable in bin/codex bin/codex-code-mode-host codex-path/rg; do
    lipo "$resources/codex-runtime/$executable" -verify_arch "$cpu"
  done
fi
