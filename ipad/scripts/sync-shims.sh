#!/usr/bin/env bash
set -euo pipefail

REPO_ROOT="$(cd "$(dirname "$0")/../.." && pwd)"
SRC="$REPO_ROOT/desktop/src-tauri/src/gamepad_shim.js"
DST="$REPO_ROOT/ipad/HomeBotCinema/Web/Scripts/gamepad_shim.js"

if [[ "${1:-}" == "--check" ]]; then
    if [[ ! -f "$DST" ]]; then
        echo "Missing $DST (run ipad/scripts/sync-shims.sh)" >&2
        exit 1
    fi
    diff -u "$SRC" "$DST"
    exit 0
fi

mkdir -p "$(dirname "$DST")"
cp "$SRC" "$DST"
echo "Synced gamepad_shim.js -> $DST"
