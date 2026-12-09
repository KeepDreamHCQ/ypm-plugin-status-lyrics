#!/usr/bin/env bash
set -euo pipefail

cd "$(dirname "$0")"
mkdir -p bin/darwin-arm64 bin/darwin-amd64
swiftc -O -target arm64-apple-macosx13.0 -framework AppKit -framework ApplicationServices -framework ImageIO -framework QuartzCore helper/main.swift -o bin/darwin-arm64/statusbar-lyrics
swiftc -O -target x86_64-apple-macosx13.0 -framework AppKit -framework ApplicationServices -framework ImageIO -framework QuartzCore helper/main.swift -o bin/darwin-amd64/statusbar-lyrics
chmod +x bin/darwin-arm64/statusbar-lyrics bin/darwin-amd64/statusbar-lyrics
