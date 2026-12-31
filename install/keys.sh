#!/bin/zsh
# Stores the service keys in the login Keychain, where the engine reads them at start:
# service "meeting-copilot", accounts anthropic, elevenlabs, deepgram, soniox, pokee (optional).
# Each key is typed at a hidden prompt by `security` itself: it never appears on screen, in the shell history or in the
# process list. Run again any time to replace a key; press Return on an empty prompt to keep the one already stored.
#   install/keys.sh            ask for every key
#   install/keys.sh soniox     ask for one key
#   install/keys.sh --check    show which keys are stored and whether each one works (never their values)
# The same as the menu bar's "Service keys…" window. After storing a key it checks it live with one free request and
# restarts the engine so the keys are used at once.
set -uo pipefail
SERVICE=meeting-copilot
ALL=(anthropic elevenlabs deepgram soniox pokee)
typeset -A WHERE
WHERE=(
  anthropic  "platform.claude.com → Settings → API keys"
  elevenlabs "elevenlabs.io → Developers → API keys (Speech to Text access)"
  deepgram   "console.deepgram.com → API keys (Member role is enough)"
  soniox     "console.soniox.com → API keys"
  pokee      "console.pokee.ai → Keys (optional: Ask without Claude)"
)
have() { security find-generic-password -s "$SERVICE" -a "$1" >/dev/null 2>&1; }
# One free request with the stored key; the key goes to curl on stdin as a header file, never in a process list.
check() {
  local k=$1 v url hdr code body
  v=$(security find-generic-password -s "$SERVICE" -a "$k" -w 2>/dev/null) || { print "MISSING"; return; }
  case $k in
    anthropic)  url='https://api.anthropic.com/v1/models?limit=1'; hdr="x-api-key: $v"$'\n''anthropic-version: 2023-06-01' ;;
    elevenlabs) url='https://api.elevenlabs.io/v1/user'; hdr="xi-api-key: $v" ;;
    deepgram)   url='https://api.deepgram.com/v1/projects'; hdr="Authorization: Token $v" ;;
    soniox)     url='https://api.soniox.com/v1/models'; hdr="Authorization: Bearer $v" ;;
    pokee)      url='https://api.pokee.ai/v1/models'; hdr="Authorization: Bearer $v" ;;
  esac
  body=$(print -r -- "$hdr" | curl -s -m 10 -H @- -w '\n%{http_code}' "$url" 2>/dev/null); code=${body##*$'\n'}
  if [[ $code == 2* ]]; then
    if [[ $k == elevenlabs && $body == *'"tier":"free"'* || $k == elevenlabs && $body == *'"tier": "free"'* ]]; then print "works for the transcript; voice translation needs a paid plan"
    else print "works"; fi
  elif [[ $k == elevenlabs && $code == 401 && $body == *missing_permissions* ]]; then print "limited key: its plan could not be checked. Voice translation needs a paid plan and a key that allows text to speech and voices"
  elif [[ $code == 401 || $code == 403 ]]; then print "REJECTED by the service (HTTP $code): check the key"
  elif [[ $code == 000 ]]; then print "could not check: no connection"
  else print "could not check now: try again in a minute"; fi
}

if [[ "${1:-}" == "--check" ]]; then
  for k in $ALL; do print "  $k: $(check $k)"; done
  exit 0
fi
names=(${@:-$ALL})
for k in $names; do
  if (( ! ${ALL[(Ie)$k]} )); then print -u2 "unknown key name: $k (one of: $ALL)"; exit 2; fi
done

for k in $names; do
  print ""
  print "== $k"
  print "   Where: ${WHERE[$k]}"
  if have $k; then
    print -n "   A $k key is stored. Replace it? [y/N] "; read -r ans
    [[ "$ans" == [yY]* ]] || { print "   kept"; continue; }
  fi
  print "   Paste the key at the prompt (it stays hidden), then Return; paste it again when asked to retype."
  # -U updates an existing item; -w as the last option makes `security` prompt for the secret itself.
  if security add-generic-password -U -s "$SERVICE" -a "$k" -l "Mimeet: $k" -j "Mimeet service key" -w; then
    have $k && print "   stored" || print -u2 "   not stored"
  else
    print -u2 "   not stored (the two entries did not match, or Keychain refused): run 'install/keys.sh $k' again"
  fi
done

print ""
print "Keys now (checked live):"
for k in $ALL; do print "  $k: $(check $k)"; done
print ""
# the engine reads keys when it starts: restart it now so they are used (a call in progress continues)
if launchctl kickstart -k gui/$UID/io.meetingcopilot.engine 2>/dev/null; then print "Mimeet restarted and uses these keys now."
else print "Mimeet is not installed yet: run install/install.sh"; fi
