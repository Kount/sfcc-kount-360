#!/bin/bash
# Upload cartridges to a code version on a sandbox and (optionally) activate it.
#
# usage: scripts/deploy.sh [--activate] [--with-devtools] [--code-version ID] [cartridge dir ...]
#
#   default cartridges: cartridges/int_kount360
#   --with-devtools     also upload tools/kount360_devtools (needed by the e2e suite to read orders)
#   --code-version      default $SFCC_CODE_VERSION or the active code version
#   --activate          activate the code version afterwards. Needed after changes to
#                       hooks.json, caches.json or steptypes.json (re-activates if already active)
#
# env: SFCC_HOST (default zzgw-001)

# shellcheck source=lib.sh
source "$(dirname "$0")/lib.sh"
need zip

activate=0
version="${SFCC_CODE_VERSION:-}"
dirs=()
while [ $# -gt 0 ]; do
    case "$1" in
        --activate) activate=1 ;;
        --with-devtools) dirs+=("$REPO_ROOT/tools/kount360_devtools") ;;
        --code-version) version=$2; shift ;;
        -h|--help) sed -n '2,13p' "$0" | sed 's/^# \{0,1\}//'; exit 0 ;;
        *) dirs+=("$1") ;;
    esac
    shift
done
dirs=("$REPO_ROOT/cartridges/int_kount360" "${dirs[@]}")

if [ -z "$version" ]; then
    version="$(ocapi GET /code_versions | python3 -c 'import json,sys;print(next((c["id"] for c in json.load(sys.stdin)["data"] if c.get("active")),""))')"
    [ -n "$version" ] || die "no active code version on $SFCC_HOST; pass --code-version"
fi
log "deploying to $SFCC_HOST code version $version: ${dirs[*]##*/}"

work="$(mktemp -d)"
trap 'rm -rf "$work"' EXIT
for d in "${dirs[@]}"; do
    [ -d "$d" ] || die "not a directory: $d"
    cp -R "$d" "$work/"
done
(cd "$work" && find . -name .DS_Store -delete && find . -name node_modules -prune -exec rm -rf {} + && zip -qr bundle.zip ./*)

webdav MKCOL "/Cartridges/$version" -o /dev/null
for d in "${dirs[@]}"; do
    webdav DELETE "/Cartridges/$version/$(basename "$d")" -o /dev/null
done
# a sandbox that has just started (or is busy) can answer 5xx for a while; retry
for attempt in 1 2 3 4 5; do
    code=$(webdav PUT "/Cartridges/$version/bundle.zip" -o /dev/null -w '%{http_code}' -T "$work/bundle.zip")
    [ "$code" -lt 300 ] && break
    log "upload attempt $attempt: HTTP $code, retrying in $((attempt * 20))s"
    sleep $((attempt * 20))
done
[ "$code" -lt 300 ] || die "upload failed: HTTP $code"
code=$(webdav POST "/Cartridges/$version/bundle.zip" -o /dev/null -w '%{http_code}' -d method=UNZIP)
[ "$code" -lt 300 ] || die "unzip failed: HTTP $code"
webdav DELETE "/Cartridges/$version/bundle.zip" -o /dev/null
log "uploaded $(wc -c < "$work/bundle.zip" | tr -d ' ') bytes"

if [ $activate -eq 1 ]; then
    active="$(ocapi GET /code_versions | python3 -c 'import json,sys;print(next((c["id"] for c in json.load(sys.stdin)["data"] if c.get("active")),""))')"
    if [ "$active" = "$version" ]; then
        # re-activating the same version needs a bounce through another one so SFCC
        # reloads hooks, caches and step types
        other="$(ocapi GET /code_versions | python3 -c 'import json,sys;v=sys.argv[1];print(next((c["id"] for c in json.load(sys.stdin)["data"] if c["id"]!=v),""))' "$version")"
        if [ -n "$other" ]; then
            ocapi PATCH "/code_versions/$other" '{"active":true}' > /dev/null || die "could not activate $other"
        else
            log "WARN: $version is the only code version; it cannot be re-activated, hooks.json changes need a new code version"
        fi
    fi
    ocapi PATCH "/code_versions/$version" '{"active":true}' > /dev/null || die "could not activate $version"
    log "activated $version (was ${active:-none})"
fi
log "done"
