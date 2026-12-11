#!/bin/bash
# Shared helpers for the scripts in this folder. Source it; do not run it.
#
# Settings come from the environment or from ~/.config/sfcc-kount-360/env
# (KEY=value lines, sourced first; see AGENTS.md "Local setup").
#   SFCC_HOST            sandbox short name, e.g. zzgw-001 (default zzgw-001)
#   SFCC_REALM           realm ID (default zzgw)
#   SFCC_CLIENT_ID       Account Manager API client ID (required)
#   SFCC_CLIENT_SECRET   its secret; if unset it is read from the macOS Keychain
#                        (service "sfcc-api-client", account = client ID)
#   SFCC_OCAPI_VERSION   Data API version (default v23_2)
#   K360_LOG_DIR         where script logs go (default <repo>/logs)
#
# Every script logs each step with a timestamp to stderr and to
# $K360_LOG_DIR/scripts-YYYYMMDD.log, so a failed run can be traced later.
# Secrets are never logged.

set -o pipefail

# Local settings (not in git): ~/.config/sfcc-kount-360/env, KEY=value lines.
K360_ENV_FILE="${K360_ENV_FILE:-$HOME/.config/sfcc-kount-360/env}"
if [ -f "$K360_ENV_FILE" ]; then
    # values already in the environment win over the file
    while IFS='=' read -r key value; do
        key="${key#export }"
        case "$key" in ''|\#*) continue ;; esac
        if [ -z "${!key}" ]; then
            value="${value%\"}"; value="${value#\"}"; value="${value%\'}"; value="${value#\'}"
            export "$key=$value"
        fi
    done < "$K360_ENV_FILE"
fi

REPO_ROOT="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
SFCC_HOST="${SFCC_HOST:-zzgw-001}"
SFCC_REALM="${SFCC_REALM:-zzgw}"
SFCC_CLIENT_ID="${SFCC_CLIENT_ID:-}"
SFCC_OCAPI_VERSION="${SFCC_OCAPI_VERSION:-v23_2}"
K360_LOG_DIR="${K360_LOG_DIR:-$REPO_ROOT/logs}"
ODS_API="https://admin.dx.commercecloud.salesforce.com/api/v1"
mkdir -p "$K360_LOG_DIR"
K360_LOG_FILE="$K360_LOG_DIR/scripts-$(date +%Y%m%d).log"
SCRIPT_NAME="$(basename "$0")"

log() {
    local line
    line="$(date -u +%Y-%m-%dT%H:%M:%SZ) [$SCRIPT_NAME] $*"
    echo "$line" >&2
    echo "$line" >> "$K360_LOG_FILE"
}

die() {
    log "ERROR: $*"
    exit 1
}

need() {
    command -v "$1" >/dev/null 2>&1 || die "missing command: $1"
}

# dx host (Business Manager, OCAPI, WebDAV) and my host (storefront)
dx_host() { echo "https://${1:-$SFCC_HOST}.dx.commercecloud.salesforce.com"; }
my_host() { echo "https://${1:-$SFCC_HOST}.my.commercecloud.salesforce.com"; }

client_secret() {
    [ -n "$SFCC_CLIENT_ID" ] || die "SFCC_CLIENT_ID is not set (export it or put it in $K360_ENV_FILE)"
    if [ -n "$SFCC_CLIENT_SECRET" ]; then
        printf '%s' "$SFCC_CLIENT_SECRET"
        return
    fi
    security find-generic-password -a "$SFCC_CLIENT_ID" -s sfcc-api-client -w 2>/dev/null \
        || die "no client secret: set SFCC_CLIENT_SECRET or add Keychain item service=sfcc-api-client account=$SFCC_CLIENT_ID"
}

# Prints an Account Manager access token (client credentials). Cached for 25 minutes.
sfcc_token() {
    local cache="${TMPDIR:-/tmp}/k360-sfcc-token-$SFCC_CLIENT_ID"
    if [ -f "$cache" ] && [ $(( $(date +%s) - $(stat -f %m "$cache" 2>/dev/null || stat -c %Y "$cache") )) -lt 1500 ]; then
        cat "$cache"
        return
    fi
    local secret resp token
    secret="$(client_secret)" || exit 1
    resp="$(curl -s -u "$SFCC_CLIENT_ID:$secret" -d grant_type=client_credentials https://account.demandware.com/dwsso/oauth2/access_token)"
    token="$(printf '%s' "$resp" | python3 -c 'import json,sys;print(json.load(sys.stdin).get("access_token",""))' 2>/dev/null)"
    [ -n "$token" ] || die "token request failed: $(printf '%s' "$resp" | head -c 300)"
    (umask 077; printf '%s' "$token" > "$cache")
    printf '%s' "$token"
}

# ocapi METHOD PATH [JSON]  -> Data API call on $SFCC_HOST; prints body, fails on HTTP >= 400
ocapi() {
    local method=$1 path=$2 data=$3 out code
    out="$(mktemp)"
    code=$(curl -s -o "$out" -w '%{http_code}' -X "$method" \
        -H "Authorization: Bearer $(sfcc_token)" -H 'Content-Type: application/json' \
        ${data:+--data "$data"} "$(dx_host)/s/-/dw/data/$SFCC_OCAPI_VERSION$path")
    if [ "$code" -ge 400 ]; then
        log "OCAPI $method $path -> HTTP $code: $(head -c 400 "$out")"
        rm -f "$out"
        return 1
    fi
    cat "$out"
    rm -f "$out"
}

# webdav METHOD PATH [curl args...]  -> WebDAV call below /on/demandware.servlet/webdav/Sites
webdav() {
    local method=$1 path=$2
    shift 2
    curl -s -X "$method" -H "Authorization: Bearer $(sfcc_token)" "$@" "$(dx_host)/on/demandware.servlet/webdav/Sites$path"
}

json_get() {
    python3 -c 'import json,sys
d=json.load(sys.stdin)
for k in sys.argv[1].split("."):
    d = d[int(k)] if isinstance(d, list) else (d or {}).get(k)
print("" if d is None else d)' "$1"
}

# run_job JOB_ID [JSON]  -> starts a job and waits; prints "<status> <exit code> <message>"
run_job() {
    local job=$1 body=${2:-'{}'} id status i
    id="$(ocapi POST "/jobs/$job/executions" "$body" | json_get id 2>/dev/null)" || return 1
    [ -n "$id" ] || { log "job $job did not start"; return 1; }
    log "job $job execution $id started"
    for i in $(seq 1 "${JOB_POLLS:-120}"); do
        sleep 3
        status="$(ocapi GET "/jobs/$job/executions/$id" | python3 -c 'import json,sys;d=json.load(sys.stdin);e=d.get("exit_status") or {};print(d.get("execution_status"),e.get("code",""),(e.get("message") or "")[:300])')"
        case "$status" in
            finished*)
                log "job $job execution $id: $status"
                echo "$status"
                case "$status" in *ERROR*) return 1 ;; esac
                return 0
                ;;
        esac
    done
    log "job $job execution $id still running after ${JOB_POLLS:-120} polls"
    return 1
}

# site_import ZIP  -> uploads a site-import archive, runs sfcc-site-archive-import, deletes the archive
site_import() {
    local zip=$1 name code result
    name="$(basename "$zip")"
    code=$(webdav PUT "/Impex/src/instance/$name" -o /dev/null -w '%{http_code}' -T "$zip")
    [ "$code" -lt 300 ] || die "upload of $name failed: HTTP $code"
    log "uploaded $name ($(wc -c < "$zip" | tr -d ' ') bytes)"
    result="$(run_job sfcc-site-archive-import "{\"file_name\":\"$name\"}")"
    local rc=$?
    # always remove the archive: it can contain API keys
    webdav DELETE "/Impex/src/instance/$name" -o /dev/null
    [ $rc -eq 0 ] || die "import of $name failed: $result"
}

# zip_dir DIR ZIP  -> zips the contents of DIR so DIR's children are at the top of ZIP under a folder
zip_dir() {
    local dir=$1 zip=$2
    (cd "$(dirname "$dir")" && find "$(basename "$dir")" -name .DS_Store -delete && zip -qr "$zip" "$(basename "$dir")")
}
