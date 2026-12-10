#!/bin/bash
# Set Kount 360 site preferences on a sandbox by importing a small preferences.xml.
#
# usage: scripts/set-preferences.sh <siteId> name=value [name=value ...]
#
#   scripts/set-preferences.sh RefArchGlobal kount360Enabled=true kount360Environment=SANDBOX \
#       kount360ClientId=903594720695281 kount360APIKey=@keychain kount360WebhooksEnabled=true
#
# Special values:
#   kount360APIKey=@keychain          read from Keychain service "kount360-api-key", account = kount360ClientId
#                                     (or K360_API_KEY if set)
#   kount360WebhookPublicKey=@file:P  read the base64 key from file P
#
# Secret values are never logged. The uploaded archive is deleted after import.
# env: SFCC_HOST

# shellcheck source=lib.sh
source "$(dirname "$0")/lib.sh"
need zip

site=$1
shift || true
[ -n "$site" ] && [ $# -gt 0 ] || die "usage: $0 <siteId> name=value ..."

client_id="$(printf '%s\n' "$@" | sed -n 's/^kount360ClientId=//p' | head -1)"
client_id="${client_id:-${K360_CLIENT_ID:-903594720695281}}"

work="$(mktemp -d)"
trap 'rm -rf "$work"' EXIT
name="k360_prefs_$(date +%s)"
mkdir -p "$work/$name/sites/$site"

shown=()
python_args=()
for kv in "$@"; do
    key="${kv%%=*}"
    value="${kv#*=}"
    case "$value" in
        @keychain)
            value="${K360_API_KEY:-$(security find-generic-password -a "$client_id" -s kount360-api-key -w 2>/dev/null)}"
            [ -n "$value" ] || die "no API key: set K360_API_KEY or add Keychain item service=kount360-api-key account=$client_id"
            ;;
        @file:*)
            value="$(tr -d '\n\r ' < "${value#@file:}")" || die "cannot read ${kv#*=@file:}"
            ;;
    esac
    python_args+=("$key" "$value")
    case "$key" in
        *APIKey|*PublicKey) shown+=("$key=****") ;;
        *) shown+=("$key=$value") ;;
    esac
done

python3 - "$work/$name/sites/$site/preferences.xml" "${python_args[@]}" <<'EOF'
import sys
from xml.sax.saxutils import escape
out, pairs = sys.argv[1], sys.argv[2:]
rows = "".join('            <preference preference-id="%s">%s</preference>\n' % (escape(pairs[i]), escape(pairs[i + 1])) for i in range(0, len(pairs), 2))
open(out, "w").write('<?xml version="1.0" encoding="UTF-8"?>\n<preferences xmlns="http://www.demandware.com/xml/impex/preferences/2007-03-31">\n    <custom-preferences>\n        <all-instances>\n' + rows + '        </all-instances>\n    </custom-preferences>\n</preferences>\n')
EOF

(cd "$work" && zip -qr "$name.zip" "$name")
log "setting preferences on $SFCC_HOST/$site: ${shown[*]}"
site_import "$work/$name.zip"
log "done"
