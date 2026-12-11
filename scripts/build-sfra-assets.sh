#!/bin/bash
# Build SFRA's compiled client JS, CSS and fonts (npm, through the Equifax Nexus mirror).
#
# usage: scripts/build-sfra-assets.sh [--force] [<sfra checkout dir>]
#
#   Prints the path of the built SFRA tree on stdout (everything else goes to stderr), so
#   callers can do:  sfra="$(scripts/build-sfra-assets.sh)"
#
#   The result is cached in $K360_CACHE/sfra-<version>-built. A cached build is reused;
#   --force rebuilds. The first build takes a few minutes of npm downloads plus the
#   quarantine pinning (see npm-install-nexus.py); later runs take a second.
#
#   The source checkout is copied first, so it stays clean. The built tree uses older patch
#   versions of some npm packages than SFRA's lockfile (the firewall quarantines the newest).
#   Fine for a test sandbox, not a release build.
#
# env: SFRA_VERSION (default v8.0.0), K360_CACHE (default ~/.cache/sfcc-kount-360), NPM_REGISTRY

# shellcheck source=lib.sh
source "$(dirname "$0")/lib.sh"
need node
need npm
need python3

SFRA_VERSION="${SFRA_VERSION:-v8.0.0}"
CACHE="${K360_CACHE:-$HOME/.cache/sfcc-kount-360}"
force=0
src=""
for a in "$@"; do
    case "$a" in
        --force) force=1 ;;
        -h|--help) sed -n '2,17p' "$0" | sed 's/^# \{0,1\}//'; exit 0 ;;
        *) src="$a" ;;
    esac
done
src="${src:-$CACHE/sfra-$SFRA_VERSION}"
built="$CACHE/sfra-$SFRA_VERSION-built"
[ -d "$src/cartridges/app_storefront_base" ] || die "no SFRA checkout at $src (provision-store.sh downloads it)"

if [ $force -eq 0 ] && [ -f "$built/cartridges/app_storefront_base/cartridge/static/default/css/global.css" ]; then
    log "SFRA $SFRA_VERSION assets already built: $built"
    echo "$built"
    exit 0
fi

curl -s -o /dev/null -m 15 -w '%{http_code}' "${NPM_REGISTRY:-https://nrm.us.equifax.com/repository/efxnpm/}" | grep -q '^200$' \
    || die "Nexus npm registry not reachable (are you on the Equifax network or VPN?)"

work="$CACHE/sfra-$SFRA_VERSION-build.tmp"
rm -rf "$work"
mkdir -p "$work"
cp -R "$src/." "$work/"
rm -rf "$work/.git"
log "installing npm packages for SFRA $SFRA_VERSION through Nexus (several minutes)"
python3 "$(dirname "$0")/npm-install-nexus.py" "$work" 2>&1 | while IFS= read -r line; do log "$line"; done
[ "${PIPESTATUS[0]}" -eq 0 ] || die "npm install failed; see the log above"

for step in compile:js compile:scss compile:fonts; do
    log "npm run $step"
    (cd "$work" && npm run "$step" >> "$K360_LOG_DIR/sfra-build-$(date +%Y%m%d).log" 2>&1) || die "npm run $step failed (see $K360_LOG_DIR/sfra-build-*.log)"
done
[ -f "$work/cartridges/app_storefront_base/cartridge/static/default/css/global.css" ] || die "build finished but global.css is missing"

rm -rf "$work/node_modules" "$built"
mv "$work" "$built"
log "built $(du -sh "$built/cartridges/app_storefront_base/cartridge/static" | cut -f1) of static files: $built"
echo "$built"
