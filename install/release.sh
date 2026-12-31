#!/bin/zsh
# Builds the file people download from GitHub Releases: build/release/Mimeet-<version>.dmg holding Mimeet.app and a
# link to Applications, so the person drags it across. With MC_SIGN_ID (a Developer ID Application identity) and MC_NOTARY_PROFILE
# (a notarytool keychain profile): the app is signed with it, notarized and stapled, then the dmg is signed, notarized and stapled
# (Apple's order); otherwise both are signed ad hoc as before.
# Refuses to finish when the app carries this Mac's home path, a user name or a key-looking string. Prints the SHA-256 for the
# release notes. Usage: install/release.sh [--no-build]
set -euo pipefail
ROOT="${0:A:h:h}"; cd "$ROOT"
[[ "${1:-}" == "--no-build" ]] || MC_SWIFT_SCRATCH=${MC_SWIFT_SCRATCH:-.build-release} install/build-app.sh | tail -1
APP=build/Mimeet.app
[[ -d "$APP" ]] || { print -u2 "build/Mimeet.app is missing"; exit 1; }
VER=$(/usr/libexec/PlistBuddy -c "Print :CFBundleShortVersionString" "$APP/Contents/Info.plist")
OUT=build/release; mkdir -p "$OUT"; DMG="$OUT/Mimeet-$VER.dmg"

# nothing of this Mac's owner inside the app (the Ko-fi link is the one intended mention)
bad=0
if grep -rl --binary-files=text "$HOME" "$APP" >/dev/null 2>&1; then print -u2 "the app carries this Mac's home path:"; grep -rl --binary-files=text "$HOME" "$APP" | head >&2; bad=1; fi
if grep -rl --binary-files=text "$PWD" "$APP" >/dev/null 2>&1; then print -u2 "the app carries the path of the folder it was built in:"; grep -rl --binary-files=text "$PWD" "$APP" | head >&2; bad=1; fi
for pat in 'sk-ant-[A-Za-z0-9_-]{20,}' 'xi-api-key: *[a-f0-9]{20,}'; do
  if grep -rlE --binary-files=text "$pat" "$APP" >/dev/null 2>&1; then print -u2 "the app carries a key-looking string ($pat)"; bad=1; fi
done
(( bad )) && exit 1

# notarize: submit, wait, read Apple's log even on success, staple; any status but Accepted stops the release
NOTARY=${MC_NOTARY_PROFILE:-}
notarize() {
  local f=$1 out id st
  out=$(xcrun notarytool submit "$f" --keychain-profile "$NOTARY" --wait --output-format json)
  id=$(print -r -- "$out" | /usr/bin/python3 -c 'import json,sys; print(json.load(sys.stdin)["id"])')
  st=$(print -r -- "$out" | /usr/bin/python3 -c 'import json,sys; print(json.load(sys.stdin)["status"])')
  xcrun notarytool log "$id" --keychain-profile "$NOTARY" "$OUT/notary-$(basename "$f").json" >/dev/null || true
  print "notarized $(basename "$f"): $st (log $OUT/notary-$(basename "$f").json)"
  [[ "$st" == Accepted ]] || { print -u2 "notarization of $f: $st"; exit 1; }
}
if [[ -n "${MC_SIGN_ID:-}" && -n "$NOTARY" ]]; then
  Z=$(mktemp -d)/Mimeet.zip; ditto -c -k --keepParent "$APP" "$Z"; notarize "$Z"; rm -f "$Z"
  xcrun stapler staple "$APP" >/dev/null && xcrun stapler validate "$APP" >/dev/null
fi

rm -f "$DMG"
# the app beside Applications over a background with an arrow (install/dmg-settings.py, dmgbuild pinned, run by uv); without uv,
# the plain image as before
if command -v uvx >/dev/null; then
  uvx --from "dmgbuild==1.6.5" dmgbuild -s install/dmg-settings.py -D app="$APP" -D background=install/dmg-background.tiff "Mimeet $VER (Apple silicon)" "$DMG" >/dev/null
else
  T=$(mktemp -d); trap 'rm -rf "$T"' EXIT
  ditto "$APP" "$T/Mimeet.app"; ln -s /Applications "$T/Applications"
  hdiutil create -quiet -volname "Mimeet $VER (Apple silicon)" -srcfolder "$T" -ov -format UDZO "$DMG"
fi
if [[ -n "${MC_SIGN_ID:-}" && -n "$NOTARY" ]]; then
  codesign --force --sign "$MC_SIGN_ID" --timestamp "$DMG"; notarize "$DMG"
  xcrun stapler staple "$DMG" >/dev/null && xcrun stapler validate "$DMG" >/dev/null
  spctl -a -vv -t open --context context:primary-signature "$DMG" 2>&1 | head -2
  spctl -a -vv -t exec "$APP" 2>&1 | head -2
fi
print "$DMG"; shasum -a 256 "$DMG"
