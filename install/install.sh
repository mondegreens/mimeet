#!/bin/zsh
# Installs Mimeet for this user. One command, safe to run again (an update):
#   install/install.sh               build, install, start
#   install/install.sh --no-build    install the app already in build/
#   install/install.sh --capture-off install, but capture does not start by itself when a call app opens the mic
# It builds Mimeet.app, refuses while a call is live (update freeze), stops the four agents, replaces the app in
# /Applications, creates the data folder, the config (kept if it exists) and the `copilot` command, checks the local
# models, starts the agents with launchctl bootstrap, verifies each one runs, and prints what is left for you.
set -euo pipefail
ROOT="${0:A:h:h}"; cd "$ROOT"
U=$(id -u); APP="/Applications/Mimeet.app"
# other copies under the app's earlier names, removed on install; the bundle ids, the data folder and the keys keep the first of them
OLDS=("$HOME/Applications/MeetingCopilot.app" "/Applications/MeetingCopilot.app" "$HOME/Applications/Soramimi.app" "/Applications/Soramimi.app" "$HOME/Applications/Mimeet.app")
LSREG=/System/Library/Frameworks/CoreServices.framework/Frameworks/LaunchServices.framework/Support/lsregister
MC="$HOME/Library/Application Support/MeetingCopilot"; LOGS="$HOME/Library/Logs/MeetingCopilot"
AGENTS=(capture localspeech engine bar)
build=1; capture_on=1
for a in "$@"; do case $a in --no-build) build=0;; --capture-off) capture_on=0;; *) print -u2 "unknown option: $a"; exit 2;; esac; done
step() { print ""; print "== $1"; }

# 1. No update during a call: ask the running engine, if any, whether a call is live.
CUR="$APP"; for o in $OLDS; do [[ -x "$CUR/Contents/MacOS/copilot" ]] || CUR="$o"; done
if [[ -x "$CUR/Contents/MacOS/copilot" && -S "$MC/run/engine.sock" ]]; then
  snap=$( (sleep 1) | "$CUR/Contents/MacOS/copilot" attach --since 0 2>/dev/null | grep -m1 '"type":"snapshot"' || true )
  if [[ "$snap" == *'"call":{'* ]]; then print -u2 "A call is live. Install after the call ends."; exit 3; fi
fi

if (( build )); then step "Build"; install/build-app.sh | tail -1; fi
[[ -d build/Mimeet.app ]] || { print -u2 "build/Mimeet.app is missing: run without --no-build"; exit 1; }

step "Stop the running agents"
# A failure between here and "Start the agents" exits (set -e) with all four stopped: start them again on exit.
stopped=0; started=0
restart_on_failure() {
  local rc=$?
  (( stopped && !started )) || return 0
  print -u2 ""; print -u2 "== Install failed after the agents were stopped (exit $rc): starting them again"
  for n in $AGENTS; do
    P="$HOME/Library/LaunchAgents/io.meetingcopilot.$n.plist"
    if [[ -f "$P" ]] && launchctl bootstrap "gui/$U" "$P" 2>/dev/null; then print -u2 "  started $n"; else print -u2 "  could not start $n"; fi
  done
}
trap restart_on_failure EXIT
for n in bar engine localspeech capture; do launchctl bootout "gui/$U/io.meetingcopilot.$n" 2>/dev/null && print "  stopped $n" || true; done
stopped=1
sleep 1
# test seam: proves the restart above (a failing step right after the stop)
[[ -n "${MC_INSTALL_FAIL_AFTER_STOP:-}" ]] && { print -u2 "  MC_INSTALL_FAIL_AFTER_STOP: failing on purpose"; false; }

step "Install the app"
for o in $OLDS; do [[ -d "$o" ]] && { "$LSREG" -u "$o" 2>/dev/null; rm -rf "$o"; print "  removed the old copy $o"; }; done
rm -rf "$APP.new"; ditto build/Mimeet.app "$APP.new"; rm -rf "$APP"; mv "$APP.new" "$APP"
# a build brought from another Mac carries the download quarantine; signed ad hoc, macOS would refuse to start its agents with it
xattr -dr com.apple.quarantine "$APP" 2>/dev/null || true
codesign --verify --deep --strict "$APP" && print "  $APP (signature verified)"
# only the installed copy is "the app" for Finder, Spotlight and the Apps view (the build copy has the same bundle id)
# a build copy never opened was never registered: "not found" (-10814) is fine, and must not stop the install
"$LSREG" -u "$ROOT/build/Mimeet.app" 2>/dev/null || true; "$LSREG" -f "$APP"
# Spotlight indexed the bundle under its temporary name (.new) during the copy: re-read it under its real one
touch "$APP"; mdimport "$APP" 2>/dev/null || true

step "Data folder"
mkdir -p "$MC"/{bin,run,ring,models} "$LOGS"

command -v pdftotext >/dev/null || print "  pdftotext not found: PDFs are read by macOS's own reader (copilot pdf-text)"

step "Local models"
if [[ -f "$MC/models/manifest.json" ]] && ! grep -q '"ok":false' "$MC/models/manifest.json"; then print "  speech models present"
else print "  downloading speech models (about 1.1 GB, once)"; "$APP/Contents/MacOS/copilot-localspeech" --provision | tail -1; fi
MC_HOME="$MC" install/provision-embedder.sh | sed 's/^/  /'

step "Config, command and agents"
# the app does this itself (Mimeet --install, SelfInstall.swift), the same code a downloaded app runs on its first
# open: missing config keys only, the `copilot` command, the four agents with this user's paths (launchctl bootstrap), each checked
if (( capture_on )); then cap=--capture-on; else cap=--capture-off; fi
started=1   # from here a failure must not restart the old agents: --install starts the new ones itself
bad=0; "$APP/Contents/MacOS/Mimeet" --install $cap | sed 's/^/  /' || bad=1

if (( capture_on )); then
  step "Permissions (now, not during your first call)"
  print "  macOS will ask for the microphone and for system audio: choose Allow."
  "$MC/bin/copilot" permissions | sed 's/^/  /' || print -u2 "  not granted yet: System Settings › Privacy & Security › Microphone, and Screen & System Audio Recording (add Mimeet with +)"
fi

step "Left for you"
# a setup file from the other Mac (Settings › Keys › Copy to another Mac) next to the kit or in Downloads: offered when a key
# is missing here; the passphrase is asked by `copilot setup import` itself, hidden
missing_key=0; for k in anthropic elevenlabs deepgram soniox; do security find-generic-password -s meeting-copilot -a $k >/dev/null 2>&1 || missing_key=1; done
setups=( "$ROOT"/*.mcsetup(N) "${ROOT:h}"/*.mcsetup(N) "$HOME/Downloads"/*.mcsetup(N) )
if (( missing_key && ${#setups} )) && [[ -t 0 ]]; then
  f="${setups[-1]}"; print -n "  Bring in the keys and settings from ${f:t}? [Y/n] "; read -r ans
  if [[ "$ans" != [nN]* ]]; then "$MC/bin/copilot" setup import --in "$f" | sed 's/^/  /' || print -u2 "  not brought in: try again in Settings › Keys › Bring from another Mac"; fi
fi
install/keys.sh --check
print "  1. Keys: run   install/keys.sh   (it asks for each missing key; nothing is shown on screen)."
print "  2. Permissions: macOS asks for the microphone and for system audio the first time a call starts; allow both."
print "     If System Settings › Privacy › Screen & System Audio Recording does not list Mimeet, add it with +."
exit $bad
