#!/bin/zsh
# Compiles the Mimeet app icon (an Icon Composer document) into what the app bundle carries:
#   Assets.car    the macOS 26 Liquid Glass icon (light, dark, tinted, clear) plus a flat 16-1024 px set for macOS 14-15
#   AppIcon.icns  the last-resort fallback (actool writes 16-256 px)
# Needs full Xcode (actool is not in the Command Line Tools). Run only when the icon changes; commit both outputs so
# build-app.sh works on a Mac without Xcode.
# Usage: make-icon.sh <AppIcon.icon> <output folder>
set -euo pipefail
ICON="${1:A}"; OUT="${2:A}"
[[ "${ICON:t}" == AppIcon.icon ]] || { echo "the document must be named AppIcon.icon (actool names the icon after it)"; exit 1; }
TMP=$(mktemp -d); trap 'rm -rf "$TMP"' EXIT
xcrun actool "$ICON" --compile "$TMP" --platform macosx --target-device mac --minimum-deployment-target 14.0 \
  --app-icon AppIcon --include-all-app-icons --enable-on-demand-resources NO --development-region en \
  --output-partial-info-plist "$TMP/partial.plist" --output-format human-readable-text --notices --warnings --errors
mkdir -p "$OUT"; cp "$TMP/Assets.car" "$TMP/AppIcon.icns" "$OUT/"
echo "wrote $OUT/Assets.car and $OUT/AppIcon.icns"
