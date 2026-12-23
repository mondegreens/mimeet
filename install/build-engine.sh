#!/bin/zsh
# Builds the engine and journal worker for the app bundle, plus runtime packages with native code, macOS arm64
# binaries only, and the official Node runtime (nodejs.org, checksum verified). Output: build/engine/
#   build/engine/node                      Node 22.23.4 darwin-arm64, signed by the Node.js Foundation (kept as is)
#   build/engine/engine/main.mjs           the engine and its CLI (attach, …)
#   build/engine/engine/voice-worker.mjs   the per-call voice worker capture starts with the bundled Node (copilot-node)
#   build/engine/engine/voice-journal-worker.mjs   the voice worker's journal thread, loaded relative to voice-worker.mjs
#   build/engine/engine/node_modules/      better-sqlite3, onnxruntime-node, onnxruntime-common (runtime files only)
#   build/engine/config/prices.json
set -euo pipefail
ROOT="${0:A:h:h}"; cd "$ROOT"
NODE_V=$(cat engine/.node-version 2>/dev/null || echo 22.23.4); NODE_V=${NODE_V#v}
TAR="node-v$NODE_V-darwin-arm64.tar.gz"; CACHE=build/cache
OUT=build/engine; rm -rf "$OUT"; mkdir -p "$OUT/engine/node_modules" "$OUT/config" "$CACHE"

# 1. Node runtime: downloaded once into build/cache, checked against nodejs.org's SHASUMS256.txt every build.
if [[ ! -f "$CACHE/$TAR" ]]; then
  curl -fsSL -o "$CACHE/SHASUMS256.txt" "https://nodejs.org/dist/v$NODE_V/SHASUMS256.txt"
  curl -fsSL -o "$CACHE/$TAR" "https://nodejs.org/dist/v$NODE_V/$TAR"
fi
(cd "$CACHE" && grep " $TAR\$" SHASUMS256.txt | shasum -a 256 -c -) >/dev/null || { print -u2 "node tarball checksum mismatch"; exit 1; }
tar -xzf "$CACHE/$TAR" -C "$CACHE" "node-v$NODE_V-darwin-arm64/bin/node"
cp "$CACHE/node-v$NODE_V-darwin-arm64/bin/node" "$OUT/node"
codesign --verify --strict "$OUT/node"          # keeps the Node.js Foundation signature and its JIT entitlements

# 2. Every shipped entry uses the same ESM/native configuration as isolated integration checks.
node engine/bundle.mjs "$OUT/engine"
# The three entries ship side by side; the worker finds its journal thread next to itself, and nothing reaches back into the
# checkout (no TypeScript import, no source entry, no absolute path of this machine).
for entry in main voice-worker voice-journal-worker; do
  [[ -s "$OUT/engine/$entry.mjs" ]] || { print -u2 "bundle entry missing: $entry.mjs"; exit 1; }
done
grep -q 'voice-journal-worker\.mjs' "$OUT/engine/voice-worker.mjs" || { print -u2 "voice-worker.mjs does not name its journal thread"; exit 1; }
# esbuild marks each bundled module with a `// path` comment line; those name what was bundled, not something loaded at run time
for f in "$OUT"/engine/*.mjs; do
  if grep -vE '^// ' "$f" | grep -qE "(from|import\() *['\"][^'\"]+\.ts['\"]|src/main\.ts"; then print -u2 "a bundle imports TypeScript sources: $f"; exit 1; fi
done
if grep -lF "$ROOT" "$OUT"/engine/*.mjs; then print -u2 "a bundle carries a path of this checkout"; exit 1; fi

# 3. Runtime packages, macOS arm64 only.
NM=engine/node_modules; DST="$OUT/engine/node_modules"
mkdir -p "$DST/better-sqlite3/prebuilds" "$DST/onnxruntime-node/bin/napi-v6/darwin" "$DST/onnxruntime-common"
cp -R "$NM/better-sqlite3/package.json" "$NM/better-sqlite3/lib" "$DST/better-sqlite3/"
cp "$NM/better-sqlite3/prebuilds/darwin-arm64.node" "$DST/better-sqlite3/prebuilds/"
cp -R "$NM/onnxruntime-node/package.json" "$NM/onnxruntime-node/dist" "$DST/onnxruntime-node/"
cp -R "$NM/onnxruntime-node/bin/napi-v6/darwin/arm64" "$DST/onnxruntime-node/bin/napi-v6/darwin/"
cp -R "$NM/onnxruntime-common/package.json" "$NM/onnxruntime-common/dist" "$DST/onnxruntime-common/"
cp config/prices.json "$OUT/config/"
print "engine built: $(du -sh "$OUT" | cut -f1) in $OUT"
