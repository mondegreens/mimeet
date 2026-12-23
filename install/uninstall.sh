#!/bin/zsh
# Stops and removes Mimeet's four agents and the app. Keeps your data: meetings (~/meetings), people profiles,
# models and config in ~/Library/Application Support/MeetingCopilot, and the keys in the Keychain.
#   install/uninstall.sh            remove the app, keep data and keys
set -uo pipefail
U=$(id -u); APP="/Applications/Mimeet.app"; OLDS=("$HOME/Applications/MeetingCopilot.app" "/Applications/MeetingCopilot.app" "$HOME/Applications/Soramimi.app" "/Applications/Soramimi.app" "$HOME/Applications/Mimeet.app")
for n in bar engine localspeech capture; do launchctl bootout "gui/$U/io.meetingcopilot.$n" 2>/dev/null && print "stopped $n"; rm -f "$HOME/Library/LaunchAgents/io.meetingcopilot.$n.plist"; done
rm -rf "$APP" && print "removed $APP"
for o in $OLDS; do [[ -d "$o" ]] && rm -rf "$o" && print "removed $o"; done
rm -f "$HOME/Library/Application Support/MeetingCopilot/bin/copilot"
# launchd unloads asynchronously: wait up to 5 s before calling anything "still loaded"
for n in bar engine localspeech capture; do
  for i in {1..10}; do launchctl print "gui/$U/io.meetingcopilot.$n" >/dev/null 2>&1 || break; sleep 0.5; done
  launchctl print "gui/$U/io.meetingcopilot.$n" >/dev/null 2>&1 && print -u2 "still loaded: $n"
done
print "Data and keys kept. To remove the keys too: security delete-generic-password -s meeting-copilot -a <name>"
