#!/bin/sh
set -eu
cd "$(dirname "$0")"
commit=28b15b4b43b7bed62b5cf6e6b0b5ff5846270535
curl --fail --silent --show-error --location --remote-name \
  "https://raw.githubusercontent.com/notofonts/notofonts.github.io/$commit/fonts/NotoSerif/unhinted/ttf/NotoSerif-Regular.ttf"
echo "a15cfbbc1539d707115111d672d590a3d70d4f74b4c0a315956da20ae19a14e1  NotoSerif-Regular.ttf" | sha256sum --check -
