#!/bin/zsh
# Prints the launchd agent file of one helper, from agent.plist.in: install/agent-plist.sh capture|localspeech|engine|bar
# launchd restarts a helper whatever ended it, but the window program only after a crash: quit by the person, it stays quit.
# @LOGS@ stays in it: the installer puts the user's own logs folder in.
set -euo pipefail
name=${1:?helper name}; prog="copilot-$name"; keep="<true/>"
if [[ "$name" == bar ]]; then prog=Mimeet; keep="<dict><key>Crashed</key><true/></dict>"; fi
sed -e "s|@NAME@|$name|g" -e "s|@PROGRAM@|$prog|g" -e "s|@KEEP_ALIVE@|$keep|g" "${0:A:h}/agent.plist.in"
