#!/bin/zsh
# Downloads the document-search embedder (multilingual-e5-base, int8 ONNX, Xenova revision pinned below) into
# $MC/models and checks every file against the SHA-256 recorded when it was chosen (E2). Skips files already correct.
# Exit 3: not enough free disk space (the setup window says so instead of blaming the connection).
set -euo pipefail
MC="${MC_HOME:-$HOME/Library/Application Support/MeetingCopilot}"
REV=1ec9243030a27d1a115d5c340572074c125b58b2
DIR="$MC/models/multilingual-e5-base@$REV"; mkdir -p "$DIR"
BASE="https://huggingface.co/Xenova/multilingual-e5-base/resolve/$REV"
# about 300 MB with room to spare: checked before anything is fetched
(( $(df -Pk "$DIR" | awk 'NR==2 {print $4}') > 600000 )) || { print -u2 "not enough free disk space"; exit 3; }
# the Mac's HTTPS proxy, which curl does not read by itself (the speech models' download uses it)
if [[ -z "${https_proxy:-}" ]] && scutil --proxy | grep -q "HTTPSEnable : 1"; then
  export https_proxy="http://$(scutil --proxy | awk '/HTTPSProxy :/ {print $3}'):$(scutil --proxy | awk '/HTTPSPort :/ {print $3}')"
fi
typeset -A SRC SUM
SRC=(model_int8.onnx onnx/model_int8.onnx tokenizer.json tokenizer.json config.json config.json)
SUM=(model_int8.onnx 9ddfd8b45086dabc59a7e1bb00463225dace8954962418b240840f2153bc87da
     tokenizer.json  62c24cdc13d4c9952d63718d6c9fa4c287974249e16b7ade6d5a85e7bbb75626
     config.json     4c27930e59106027abab56f7531c1fa6b14bbf31e8229ec36d68affa4e869bcd)
for f in ${(k)SRC}; do
  have=$( [[ -f "$DIR/$f" ]] && shasum -a 256 "$DIR/$f" | cut -d' ' -f1 || echo none )
  if [[ "$have" != "${SUM[$f]}" ]]; then
    print "downloading $f"; get() { curl -fsSL --retry 3 --retry-delay 2 --connect-timeout 20 --speed-limit 1000 --speed-time 60 "$@" -o "$DIR/$f.part" "$BASE/${SRC[$f]}"; }
    # a broken download goes on where it stopped; a part the server will not resume (already whole, or changed) starts over
    get -C - || { rm -f "$DIR/$f.part"; get; }
    got=$(shasum -a 256 "$DIR/$f.part" | cut -d' ' -f1)
    [[ "$got" == "${SUM[$f]}" ]] || { rm -f "$DIR/$f.part"; print -u2 "checksum mismatch for $f"; exit 1; }   # a bad resume starts over next time
    mv "$DIR/$f.part" "$DIR/$f"
  fi
done
for f in ${(k)SUM}; do print "${SUM[$f]}  $f"; done > "$DIR/SHA256SUMS"
print "embedder ready: $DIR"
