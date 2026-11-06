#!/bin/bash
# Compile one arm64 binary and sign it with the stable "Switchboard Dev" identity (ad-hoc if absent).
set -euo pipefail
cd "$(dirname "$0")/.."
mkdir -p dist
bun build --compile --target=bun-darwin-arm64 src/cli/main.ts --outfile dist/switchboard
if security find-identity -v -p codesigning | grep -q '"Switchboard Dev"'; then
  codesign --force --sign "Switchboard Dev" --identifier vc.aihouse.switchboard dist/switchboard
  echo "✓ dist/switchboard signed (Switchboard Dev)"
else
  codesign --force --sign - --identifier vc.aihouse.switchboard dist/switchboard
  echo "! dist/switchboard ad-hoc signed; run scripts/make-dev-cert.sh so FDA survives rebuilds"
fi
