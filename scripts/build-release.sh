#!/bin/bash
# Build the release zip that is attached to a GitHub release.
#
# usage: scripts/build-release.sh [version]     (default: version in package.json)
#
# Output: dist/sfcc-kount-360-<version>.zip containing
#   cartridges/int_kount360/          the cartridge (upload to the merchant's code version)
#   metadata/site_template/           Business Manager site import (replace SITEID first)
#   README.md, CHANGELOG.md, LICENSE  (LICENSE when present)
# Dev-only content (tools/, test/, scripts/, docs/spike) is not included.
#
# Checks before building: version is the same in package.json and
# cartridges/int_kount360/cartridge/scripts/kount360/version.js, CHANGELOG.md
# has a section for it, unit tests pass, and the working tree is clean.

# shellcheck source=lib.sh
source "$(dirname "$0")/lib.sh"
need zip
need node

cd "$REPO_ROOT" || exit 1
pkg_version="$(node -p 'require("./package.json").version')"
js_version="$(node -p 'require("./cartridges/int_kount360/cartridge/scripts/kount360/version.js")')"
version="${1:-$pkg_version}"

[ "$version" = "$pkg_version" ] || die "package.json has $pkg_version, building $version"
[ "$version" = "$js_version" ] || die "version.js has $js_version, package.json has $pkg_version"
grep -q "^## \[$version\]" CHANGELOG.md || die "CHANGELOG.md has no section '## [$version]'"
if [ -n "$(git status --porcelain)" ] && [ "$ALLOW_DIRTY" != "1" ]; then
    die "working tree is not clean (set ALLOW_DIRTY=1 to build anyway, never for a real release)"
fi
log "running unit tests"
npm test --silent > "$K360_LOG_DIR/release-unit-tests.log" 2>&1 || die "unit tests failed; see $K360_LOG_DIR/release-unit-tests.log"

name="sfcc-kount-360-$version"
work="$(mktemp -d)"
trap 'rm -rf "$work"' EXIT
mkdir -p "$work/$name/metadata"
cp -R cartridges "$work/$name/"
cp -R metadata/site_template "$work/$name/metadata/"
cp README.md CHANGELOG.md "$work/$name/"
[ -f LICENSE ] && cp LICENSE "$work/$name/"
find "$work" -name .DS_Store -delete
mkdir -p dist
rm -f "dist/$name.zip"
(cd "$work" && zip -qr "$REPO_ROOT/dist/$name.zip" "$name")
log "built dist/$name.zip ($(wc -c < "dist/$name.zip" | tr -d ' ') bytes), sha256 $(shasum -a 256 "dist/$name.zip" | cut -d' ' -f1)"
unzip -l "dist/$name.zip" | tail -n +4 | sed '$d' | sed '$d' | awk '{print $4}' >&2
