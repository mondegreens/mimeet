#!/bin/zsh
# Builds Mimeet.app and ad-hoc signs it inside-out: the bar, capture, local speech, the engine
# (bundled Node + engine bundle, from install/build-engine.sh) and the `copilot` CLI.
# Signed ad hoc (`codesign -s -`) unless MC_SIGN_ID names a Developer ID Application identity in the keychain: then every binary is
# signed with it and a secure timestamp, and the bundled Node is re-signed with our own entitlements (Apple's notarization rules).
# Output: build/Mimeet.app
set -euo pipefail
ROOT="${0:A:h:h}"
cd "$ROOT"
SHA=$(git rev-parse --short HEAD 2>/dev/null || echo dev)
# MC_SWIFT_SCRATCH: build in another folder (e.g. .build-mw) so a test run that uses swift/.build/release keeps its binaries
SCR=${MC_SWIFT_SCRATCH:-.build}; mkdir -p "swift/$SCR"
# the C++ checks compile their file names in: without this the app carries the path of the folder it was built in
NOPATH=(-Xcxx "-ffile-prefix-map=$ROOT/=")
(cd swift && swift build --disable-keychain -c release --scratch-path "$SCR" $NOPATH > "$SCR/last.log" 2>&1) || { grep -E 'error:' "swift/$SCR/last.log" | head; exit 1; }
BIN="$(cd swift && swift build --disable-keychain -c release --scratch-path "$SCR" --show-bin-path)"
APP=build/Mimeet.app
LOGS="$HOME/Library/Logs/MeetingCopilot"
rm -rf "$APP"; mkdir -p "$APP/Contents/MacOS" "$APP/Contents/Library/LaunchAgents"
cp install/Info-app.plist "$APP/Contents/Info.plist"
/usr/libexec/PlistBuddy -c "Add :MCBuildSHA string $SHA" "$APP/Contents/Info.plist"
# A new CFBundleVersion on every build: Background Task Management keeps the launch constraint (the old ad-hoc cdhash) of an
# agent's first registration and refuses to spawn a rebuilt binary under the same app version (C1 evidence/launchd-update).
/usr/libexec/PlistBuddy -c "Set :CFBundleVersion $(date +%s)" "$APP/Contents/Info.plist"
cp "$BIN/copilot-capture" "$BIN/copilot-localspeech" "$BIN/copilot-voiceout" "$APP/Contents/MacOS/"
# The window program also carries an Intel slice: on an Intel Mac it says "needs Apple silicon" and quits, instead of
# macOS's bare "not supported". Only the bar: it needs nothing beyond CopilotKit, and it is what Finder opens.
(cd swift && swift build --disable-keychain -c release --scratch-path "$SCR-x86" --triple x86_64-apple-macosx14.2 --product copilot-bar > "$SCR/last-x86.log" 2>&1) || { grep -E 'error:' "swift/$SCR/last-x86.log" | head; exit 1; }
XBIN="$(cd swift && swift build --disable-keychain -c release --scratch-path "$SCR-x86" --triple x86_64-apple-macosx14.2 --show-bin-path)"
# the window program is the app's own executable, named Mimeet (macOS's "App Background Activity" notice and
# Login Items showed "copilot-bar", right after the person had to force the app open); its agent keeps the label io.meetingcopilot.bar
lipo -create "$BIN/copilot-bar" "$XBIN/copilot-bar" -output "$APP/Contents/MacOS/Mimeet"
# The engine: one launcher binary under two names, the Node runtime (keeps the Node.js Foundation signature and its JIT
# entitlements), the bundle and its native packages in Resources, and the price table.
install/build-engine.sh
cp "$BIN/copilot-launcher" "$APP/Contents/MacOS/copilot-engine"; cp "$BIN/copilot-launcher" "$APP/Contents/MacOS/copilot"
cp build/engine/node "$APP/Contents/MacOS/copilot-node"
# no debug symbols in what ships: they hold the build folder's absolute path (the builder's home and user name)
for b in copilot-capture copilot-localspeech Mimeet copilot-voiceout copilot-engine copilot; do strip -S "$APP/Contents/MacOS/$b"; done
mkdir -p "$APP/Contents/Resources"; cp -R build/engine/engine build/engine/config "$APP/Contents/Resources/"
# the third-party licences travel with the app (release research)
cp THIRD-PARTY-NOTICES.md "$APP/Contents/Resources/"
# and their full texts, which the licences ask for in every copy
install/licenses.sh "$APP/Contents/Resources/licenses"
# the document-search model download, run by the setup window on a Mac without the repo
cp install/provision-embedder.sh "$APP/Contents/Resources/provision-embedder.sh"
# the app icon: install/AppIcon.icon compiled by install/make-icon.sh (Assets.car: macOS 26 glass + flat set; .icns: fallback)
cp install/Assets.car install/AppIcon.icns "$APP/Contents/Resources/"
for n in capture localspeech bar engine; do
  # @LOGS@ stays in the bundle: the installer puts the user's own logs folder in (the build carried the builder's home path)
  install/agent-plist.sh "$n" > "$APP/Contents/Library/LaunchAgents/io.meetingcopilot.$n.plist"
  plutil -lint "$APP/Contents/Library/LaunchAgents/io.meetingcopilot.$n.plist" >/dev/null
done
# Inside-out: device helpers retain their audio entitlement; only the UI that uses EventKit gets calendar access.
# Native addons in Resources are ad-hoc signed so the sealed bundle verifies; Node loads them (library validation off in
# Node's own entitlements).
SIGN_ID=${MC_SIGN_ID:--}; TS=(); [[ "$SIGN_ID" == - ]] || TS=(--timestamp)
find "$APP/Contents/Resources/engine" \( -name "*.node" -o -name "*.dylib" \) -exec codesign --force --sign "$SIGN_ID" "${TS[@]}" --options runtime {} \;
# capture records the call and the mic; localspeech only reads capture's ring files, so it gets no device entitlement
codesign --force --sign "$SIGN_ID" "${TS[@]}" --options runtime --identifier io.meetingcopilot.localspeech "$APP/Contents/MacOS/copilot-localspeech"
for n in capture bar; do
  ENT=install/entitlements-swift.plist
  if [[ "$n" == bar ]]; then ENT=install/entitlements-bar.plist; fi
  codesign --force --sign "$SIGN_ID" "${TS[@]}" --options runtime --identifier "io.meetingcopilot.$n" \
    --entitlements "$ENT" "$APP/Contents/MacOS/$([[ $n == bar ]] && print Mimeet || print copilot-$n)"
done
# the English voice player: output only, never a microphone, so no entitlements
codesign --force --sign "$SIGN_ID" "${TS[@]}" --options runtime --identifier io.meetingcopilot.voiceout "$APP/Contents/MacOS/copilot-voiceout"
# the launcher under its two names: no device access, so no entitlements
codesign --force --sign "$SIGN_ID" "${TS[@]}" --options runtime --identifier io.meetingcopilot.engine "$APP/Contents/MacOS/copilot-engine"
codesign --force --sign "$SIGN_ID" "${TS[@]}" --options runtime --identifier io.meetingcopilot.cli "$APP/Contents/MacOS/copilot"
# Node: the Node.js Foundation's signature stays when signing ad hoc; with a Developer ID it is re-signed with our identity and only
# allow-jit, the one entitlement V8 needs (its own carry get-task-allow, which notarization refuses, and unsigned executable memory,
# which Apple warns against; the engine, ONNX and SQLite run without it)
if [[ "$SIGN_ID" == - ]]; then codesign --verify --strict "$APP/Contents/MacOS/copilot-node"
else codesign --force --sign "$SIGN_ID" --timestamp --options runtime --identifier io.meetingcopilot.node --entitlements install/entitlements-node.plist "$APP/Contents/MacOS/copilot-node"; fi
codesign --force --sign "$SIGN_ID" "${TS[@]}" --options runtime --entitlements install/entitlements-bar.plist "$APP"
codesign --verify --deep --strict --verbose=2 "$APP"
for b in copilot-capture copilot-localspeech Mimeet copilot-engine; do codesign -dv "$APP/Contents/MacOS/$b" 2>&1 | grep -E 'Identifier|CDHash=|Info.plist|Signature'; done
echo "built $APP sha=$SHA"
