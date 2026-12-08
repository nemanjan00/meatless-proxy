#!/bin/sh
# Renders the PWA icons (public/icons) from the leaf: public/favicon.svg for the regular ones,
# scripts/icon-maskable.svg (full bleed, the leaf inside the safe zone) for the maskable ones.
# Needs rsvg-convert (librsvg). The PNGs are committed; run this again after changing either SVG.
set -eu
cd "$(dirname "$0")/.."
mkdir -p public/icons
rsvg-convert -w 192 -h 192 public/favicon.svg -o public/icons/icon-192.png
rsvg-convert -w 512 -h 512 public/favicon.svg -o public/icons/icon-512.png
rsvg-convert -w 192 -h 192 scripts/icon-maskable.svg -o public/icons/icon-maskable-192.png
rsvg-convert -w 512 -h 512 scripts/icon-maskable.svg -o public/icons/icon-maskable-512.png
