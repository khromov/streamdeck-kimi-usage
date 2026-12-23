#!/bin/zsh
# Renders the plugin's PNG icons (and a preview sheet) with headless Chrome.
# Usage: scripts/build-images.sh [all-states-preview.png]
set -euo pipefail
cd "${0:A:h}/.."
chrome="/Applications/Google Chrome.app/Contents/MacOS/Google Chrome"
work=$(mktemp -d)
trap 'rm -rf "$work"' EXIT

node scripts/render.mjs "$work" >/dev/null

shot() { # svg-or-html, width, height, out.png
  "$chrome" --headless=new --disable-gpu --hide-scrollbars --force-device-scale-factor=1 \
    --default-background-color=00000000 --window-size="$2,$3" --screenshot="$4" "file://$1" >/dev/null 2>&1
}

for f in "$work"/*.svg; do
  name=${f:t:r}
  size=$(sed -nE 's/^<svg [^>]*width="([0-9]+)".*/\1/p' "$f" | head -1)
  shot "$f" "$size" "$size" "com.khromov.kimi-usage.sdPlugin/imgs/$name.png"
done
echo "icons: $(ls com.khromov.kimi-usage.sdPlugin/imgs | tr '\n' ' ')"

# README screenshots, at 2x
"$chrome" --headless=new --disable-gpu --hide-scrollbars --force-device-scale-factor=2 \
  --default-background-color=00000000 --window-size=696,212 --screenshot=docs/keys.png "file://$work/keys.html" >/dev/null 2>&1
"$chrome" --headless=new --disable-gpu --hide-scrollbars --force-device-scale-factor=2 \
  --window-size=380,366 --screenshot=docs/settings.png "file://$work/settings.html" >/dev/null 2>&1
echo "screenshots: docs/keys.png docs/settings.png"

if [[ -n "${1:-}" ]]; then
  shot "$work/preview.html" 720 744 "$1"
  echo "preview: $1"
fi
