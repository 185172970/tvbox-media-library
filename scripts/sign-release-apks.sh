#!/usr/bin/env bash
set -euo pipefail

: "${ANDROID_SIGNING_KEYSTORE:?Missing release keystore}"
: "${ANDROID_SIGNING_STORE_PASSWORD:?Missing keystore password}"
: "${ANDROID_SIGNING_KEY_ALIAS:?Missing key alias}"
: "${ANDROID_SIGNING_KEY_PASSWORD:?Missing key password}"
: "${ANDROID_SIGNING_CERT_SHA256:?Missing expected certificate fingerprint}"

build_tools="${ANDROID_SDK_ROOT:-${ANDROID_HOME:?Set ANDROID_HOME}}/build-tools/${ANDROID_BUILD_TOOLS_VERSION:-35.0.0}"
version=$(node -p "require('./package.json').version")
mkdir -p dist-release
work=$(mktemp -d)
trap 'rm -rf "$work"' EXIT
expected=$(printf '%s' "$ANDROID_SIGNING_CERT_SHA256" | tr -d ':[:space:]' | tr '[:upper:]' '[:lower:]')
[[ "$expected" =~ ^[a-f0-9]{64}$ ]] || { echo "Invalid release certificate fingerprint" >&2; exit 1; }

for flavor in mobile tv tvLegacy; do
  case "$flavor" in
    mobile|tv) suffix="$flavor" ;;
    tvLegacy) suffix="tv-android4" ;;
  esac
  source="android/app/build/outputs/apk/$flavor/release/app-$flavor-release-unsigned.apk"
  aligned="$work/$flavor.apk"
  dest="dist-release/TVBox-Media-Library-$version-android-$suffix.apk"
  "$build_tools/zipalign" -P 16 -f 4 "$source" "$aligned"
  "$build_tools/apksigner" sign \
    --ks "$ANDROID_SIGNING_KEYSTORE" \
    --ks-key-alias "$ANDROID_SIGNING_KEY_ALIAS" \
    --ks-pass env:ANDROID_SIGNING_STORE_PASSWORD \
    --key-pass env:ANDROID_SIGNING_KEY_PASSWORD \
    --out "$dest" "$aligned"
  report=$("$build_tools/apksigner" verify --print-certs "$dest")
  actual=$(printf '%s\n' "$report" | awk -F': ' '/^Signer #[0-9]+ certificate SHA-256 digest:/ { print $2 }')
  [[ "$actual" == "$expected" ]] || { echo "Unexpected signing certificate in $flavor" >&2; exit 1; }
  rm -f "$dest.idsig"
done
