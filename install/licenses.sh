#!/bin/zsh
# Puts the full licence text of every third-party part of the app into a folder: licenses.sh <folder>
# The licences ask for their text in every copy, so a part without one stops the build. Runs after the Swift build and
# build-engine.sh, which fetch FluidAudio and Node. THIRD-PARTY-NOTICES.md is the list a person reads.
set -euo pipefail
ROOT="${0:A:h:h}"; OUT="${1:?usage: licenses.sh <folder>}"; mkdir -p "$OUT"; OUT="${OUT:A}"; cd "$ROOT"
CACHE=build/cache; SCR=${MC_SWIFT_SCRATCH:-.build}
put() { [[ -s "$1" ]] || { print -u2 "no licence text for $2 ($1)"; exit 1; }; cp "$1" "$OUT/$2"; }

# the engine's npm packages: every one the lock file installs for the app itself
node -e 'for (const [k, v] of Object.entries(require("./engine/package-lock.json").packages)) if (k && !v.dev) console.log(k)' | while IFS= read -r pkg; do
  name=${pkg##*node_modules/}
  # Microsoft leaves the text out of these packages: fetched below
  [[ "$name" == onnxruntime-* ]] && continue
  text=$(find "engine/$pkg" -maxdepth 1 -type f \( -iname 'licen[cs]e*' -o -iname 'copying*' \) | head -1)
  put "${text:-engine/$pkg/LICENSE}" "LICENSE-${name//\//-}"
done

# ONNX Runtime: its licence and the notices of what it contains, from the tag of the installed version, checked by SHA-256
ORT_V=1.31.1
[[ "$(node -p 'require("./engine/node_modules/onnxruntime-node/package.json").version')" == "$ORT_V" ]] || { print -u2 "ONNX Runtime changed: update ORT_V and the two checksums in install/licenses.sh"; exit 1; }
typeset -A ORT_SUM
ORT_SUM=(LICENSE 2f07c72751aed99790b8a4869cf2311df85a860b22ded05fa22803587a48922c
         ThirdPartyNotices.txt 143764b952fdb1a7c69ce653bfba74a7744d6a8a573bfb73e235fba356c83de3)
for f in ${(k)ORT_SUM}; do
  c="$CACHE/onnxruntime-$ORT_V-$f"
  [[ -f "$c" ]] || { mkdir -p "$CACHE"; curl -fsSL --max-time 60 -o "$c" "https://raw.githubusercontent.com/microsoft/onnxruntime/v$ORT_V/$f"; }
  [[ "$(shasum -a 256 "$c" | cut -d' ' -f1)" == "$ORT_SUM[$f]" ]] || { rm -f "$c"; print -u2 "ONNX Runtime $f: checksum mismatch"; exit 1; }
done
put "$CACHE/onnxruntime-$ORT_V-LICENSE" LICENSE-onnxruntime
put "$CACHE/onnxruntime-$ORT_V-ThirdPartyNotices.txt" NOTICES-onnxruntime.txt

# Node.js: one file with the licences of Node and of everything inside it
NODE_V=$(cat engine/.node-version 2>/dev/null || echo 22.23.4); NODE_V=${NODE_V#v}
tar -xzOf "$CACHE/node-v$NODE_V-darwin-arm64.tar.gz" "node-v$NODE_V-darwin-arm64/LICENSE" > "$OUT/LICENSE-node"
[[ -s "$OUT/LICENSE-node" ]] || { print -u2 "no licence text for Node.js"; exit 1; }

# FluidAudio, with the texts of the code it contains
FA="swift/$SCR/checkouts/FluidAudio"
put "$FA/LICENSE" LICENSE-fluidaudio
find "$FA/ThirdPartyLicenses" -type f | while IFS= read -r f; do n=${f#$FA/ThirdPartyLicenses/}; put "$f" "fluidaudio-${n//\//-}"; done

# the echo canceller
for f in LICENSE-webrtc PATENTS-webrtc LICENSE-abseil; do put "swift/Sources/MCAEC3/$f" "$f"; done
print "licences: $(ls "$OUT" | wc -l | tr -d ' ') texts"
