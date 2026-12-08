#!/usr/bin/env bash
set -euo pipefail

cd "$(dirname "$0")"
mkdir -p bin/darwin-arm64
swiftc -O -framework AppKit helper/main.swift -o bin/darwin-arm64/statusbar-lyrics
chmod +x bin/darwin-arm64/statusbar-lyrics
