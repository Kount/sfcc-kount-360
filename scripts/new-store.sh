#!/bin/bash
# Create a brand new sandbox with a working Kount 360 test store, that deletes itself.
#
# usage: scripts/new-store.sh [--ttl HOURS] [--no-assets] [--no-configure] [--e2e] [--keep-on-failure]
#
#   1. preflight: API client works (roles), Nexus, GitHub login, Kount 360 key in Keychain
#   2. sandbox.sh create <ttl>: new sandbox in realm $SFCC_REALM with OCAPI + WebDAV for this client.
#      The ODS API deletes it when the TTL ends (default 48 hours); nothing else to clean up.
#      A failed create is retried (the ODS API fails now and then for no stated reason).
#   3. provision-store.sh --assets: SFRA, demo data, int_kount360, metadata, search index,
#      compiled client assets (built once and cached), and the Kount 360 preferences
#   4. --e2e: run the end-to-end suite against the new store
#   5. prints host, storefront and webhook URLs and the expiry time
#
#   --ttl HOURS         sandbox lifetime (default 48; 0 = never expires, and counts against the realm forever)
#   --no-assets         skip the SFRA client asset build (storefront unstyled, 25 minutes faster the first time)
#   --no-configure      do not turn Kount 360 on (set preferences by hand later)
#   --e2e               run test/e2e against the new store at the end
#   --keep-on-failure   do not delete the sandbox if provisioning fails (default: delete a sandbox
#                       created by this run, so failed runs do not leave stores behind)
#
# Takes 30 to 60 minutes (about 4 for the sandbox, 20 to 40 for the demo-data import).
# Run it in a terminal that stays open, or: nohup scripts/new-store.sh > /tmp/new-store.log 2>&1 &
#
# Not automated (see AGENTS.md "A brand new store"): the Custom Log Settings entry for
# category kount360, and the webhook in the Kount 360 portal (the script prints the URL).

# shellcheck source=lib.sh
source "$(dirname "$0")/lib.sh"
need curl
need python3

ttl=48
assets=1
configure=1
e2e=0
keep=0
while [ $# -gt 0 ]; do
    case "$1" in
        --ttl) ttl=$2; shift ;;
        --no-assets) assets=0 ;;
        --no-configure) configure=0 ;;
        --e2e) e2e=1 ;;
        --keep-on-failure) keep=1 ;;
        -h|--help) sed -n '2,26p' "$0" | sed 's/^# \{0,1\}//'; exit 0 ;;
        *) die "unknown option $1" ;;
    esac
    shift
done
case "$ttl" in ''|*[!0-9]*) die "--ttl must be a whole number of hours" ;; esac

K360_CLIENT_ID="${K360_CLIENT_ID:-903594720695281}"
WEBHOOK_KEY_FILE="${K360_WEBHOOK_PUBLIC_KEY_FILE:-$HOME/.config/sfcc-kount-360/kount360-webhook-public-key.b64}"
started_at=$(date +%s)

log "== preflight"
"$REPO_ROOT/scripts/sandbox.sh" check || die "sandbox API not usable (AGENTS.md > Environments > 1. Accounts and roles)"
gh auth status >/dev/null 2>&1 || die "gh is not logged in (needed to download SFRA and the demo data)"
if [ $assets -eq 1 ]; then
    curl -s -o /dev/null -m 15 -w '%{http_code}' https://nrm.us.equifax.com/repository/efxnpm/ | grep -q '^200$' \
        || die "Nexus is not reachable (Equifax network or VPN?). Use --no-assets to skip the asset build"
fi
if [ $configure -eq 1 ]; then
    if [ -z "$K360_API_KEY" ] && ! security find-generic-password -a "$K360_CLIENT_ID" -s kount360-api-key -w >/dev/null 2>&1; then
        die "no Kount 360 API key. Add it: security add-generic-password -s kount360-api-key -a $K360_CLIENT_ID -w   (or use --no-configure)"
    fi
    [ -f "$WEBHOOK_KEY_FILE" ] || log "WARN: $WEBHOOK_KEY_FILE not found: webhooks stay off until you set kount360WebhookPublicKey"
fi

# A sandbox that ends in state "failed" is useless and still counts against the realm: remove it.
delete_failed() {
    local h
    "$REPO_ROOT/scripts/sandbox.sh" list 2>/dev/null | awk '$2=="failed"{print $1}' | while read -r h; do
        log "removing failed sandbox $h"
        FORCE=1 "$REPO_ROOT/scripts/sandbox.sh" delete "$h" >/dev/null 2>&1
    done
    for _ in $(seq 1 30); do
        "$REPO_ROOT/scripts/sandbox.sh" list 2>/dev/null | grep -q ' deleting ' || return 0
        sleep 20
    done
}

log "== creating sandbox (ttl ${ttl}h)"
host=""
for attempt in 1 2 3; do
    out="$("$REPO_ROOT/scripts/sandbox.sh" create "$ttl")" && host="$(printf '%s\n' "$out" | awk '/ started /{print $1}' | tail -1)"
    [ -n "$host" ] && break
    log "create attempt $attempt failed"
    delete_failed
done
[ -n "$host" ] || die "could not create a sandbox after 3 attempts. Check realm capacity in Control Center"
log "sandbox $host is started"

fail() {
    log "ERROR: $*"
    if [ $keep -eq 0 ]; then
        log "deleting $host (use --keep-on-failure to keep it for debugging)"
        FORCE=1 "$REPO_ROOT/scripts/sandbox.sh" delete "$host" >/dev/null 2>&1
    else
        log "kept $host. Resume with: SFCC_HOST=$host scripts/provision-store.sh --skip-sfra --skip-data"
    fi
    exit 1
}

log "== provisioning $host"
export SFCC_HOST="$host"
export K360_WEBHOOK_PUBLIC_KEY_FILE="$WEBHOOK_KEY_FILE"
[ -f "$WEBHOOK_KEY_FILE" ] || unset K360_WEBHOOK_PUBLIC_KEY_FILE
args=()
[ $assets -eq 1 ] && args+=(--assets)
[ $configure -eq 1 ] && args+=(--configure)
"$REPO_ROOT/scripts/provision-store.sh" "${args[@]}" || fail "provisioning failed"

if [ $e2e -eq 1 ]; then
    log "== end-to-end suite"
    need go
    (cd "$REPO_ROOT/test/e2e" && E2E=1 SFCC_HOST="$host" go test -v -count=1 -timeout 45m .) || fail "e2e suite failed"
fi

eol="$("$REPO_ROOT/scripts/sandbox.sh" status "$host" | sed -n 's/.*ttl=\([^ ]*\).*/\1/p')"
mins=$(( ($(date +%s) - started_at) / 60 ))
log "== done in ${mins} min"
cat >&2 <<EOF

  Sandbox        $host   (expires $eol, deleted automatically)
  Business Mgr   https://$host.dx.commercecloud.salesforce.com/on/demandware.store/Sites-Site
  Storefront     https://$host.my.commercecloud.salesforce.com/on/demandware.store/Sites-RefArchGlobal-Site/en_GB/Home-Show
  Webhook URL    https://$host.my.commercecloud.salesforce.com/on/demandware.store/Sites-RefArchGlobal-Site/en_GB/Kount360-Webhook

  Still manual:  Custom Log Settings, category kount360 = INFO (Business Manager > Administration > Operations)
                 Kount 360 portal: register the webhook URL above (needed only for webhook tests)
EOF
echo "$host"
