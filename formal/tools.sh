#!/bin/sh
# Fetch the pinned TLA+ checker and Java runtime into a per-user cache, check them, and print two export lines.
#   eval "$(sh formal/tools.sh)"      sets TLA2TOOLS and JAVA for a TLC or statechart run
# Nothing is installed system-wide and nothing is written into the repository. A second run downloads nothing.
# curl reads HTTPS_PROXY, ALL_PROXY and NO_PROXY from the caller.
set -eu

TLA_VERSION=1.7.4
TLA_SHA=936a262061c914694dfd669a543be24573c45d5aa0ff20a8b96b23d01e050e88
JRE_VERSION=25.0.5.1_2

case "$(uname -s)/$(uname -m)" in
  Darwin/arm64) platform=aarch64_mac; JRE_SHA=70adbb3ce5cf924c8b60dd84272fdd5fba6d021014aa0c1f5cf66a198bd270c5 ;;
  Darwin/x86_64) platform=x64_mac; JRE_SHA=fac7e81bba96b45cfc3381dbc8bbca6ffd129e3e30aed70493245b61dde7d639 ;;
  Linux/aarch64) platform=aarch64_linux; JRE_SHA=c6161dcfb365024fbfbcda265343d562d6f821c78dd8e7aeaeaf294893f6ff8b ;;
  Linux/x86_64) platform=x64_linux; JRE_SHA=2edef9e4f81ec5ee426d023336d4cfbd7b4644e99884e7a73a6a867b70b17acf ;;
  *) echo "formal/tools.sh: no pinned Java runtime for $(uname -s)/$(uname -m)" >&2; exit 1 ;;
esac

cache="${XDG_CACHE_HOME:-$HOME/.cache}/supamec-formal"
jar="$cache/tla2tools-$TLA_VERSION.jar"
jre="$cache/jre-$JRE_VERSION-$platform"
mkdir -p "$cache"
work=
trap '[ -z "$work" ] || rm -rf "$work"' EXIT
trap 'exit 130' INT TERM

checked() { # file sha256
  if command -v shasum >/dev/null; then sum=$(shasum -a 256 "$1"); else sum=$(sha256sum "$1"); fi
  [ "${sum%% *}" = "$2" ]
}

fetch() { # url sha256 file
  echo "formal/tools.sh: fetching $1" >&2
  curl -fsSL --retry 2 -o "$3" "$1"
  checked "$3" "$2" || { echo "formal/tools.sh: checksum mismatch for $1" >&2; exit 1; }
}

java_in() { # A Mac archive keeps the runtime under Contents/Home.
  if [ -x "$1/Contents/Home/bin/java" ]; then echo "$1/Contents/Home/bin/java"; else echo "$1/bin/java"; fi
}

if [ ! -f "$jar" ] || ! checked "$jar" "$TLA_SHA"; then
  work=$(mktemp -d "$cache/work.XXXXXX")
  fetch "https://github.com/tlaplus/tlaplus/releases/download/v$TLA_VERSION/tla2tools.jar" "$TLA_SHA" "$work/tla2tools.jar"
  mv "$work/tla2tools.jar" "$jar"
  rm -rf "$work"; work=
fi

# The folder appears only after its archive passed the checksum and unpacked in full.
if [ ! -x "$(java_in "$jre")" ]; then
  work=$(mktemp -d "$cache/work.XXXXXX")
  tag="jdk-$(echo "$JRE_VERSION" | tr _ +)"
  fetch "https://github.com/adoptium/temurin25-binaries/releases/download/$(echo "$tag" | sed 's/+/%2B/')/OpenJDK25U-jre_${platform%_*}_${platform#*_}_hotspot_$JRE_VERSION.tar.gz" \
    "$JRE_SHA" "$work/jre.tar.gz"
  mkdir "$work/jre"
  tar -xzf "$work/jre.tar.gz" -C "$work/jre" --strip-components 1
  rm -rf "$jre"
  mv "$work/jre" "$jre"
  rm -rf "$work"; work=
fi

quoted() { printf "'%s'" "$(printf %s "$1" | sed "s/'/'\\\\''/g")"; }
echo "export TLA2TOOLS=$(quoted "$jar")"
echo "export JAVA=$(quoted "$(java_in "$jre")")"
