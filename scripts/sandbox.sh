#!/bin/bash
# Manage On-Demand Sandboxes through the Salesforce ODS API (what Control Center does).
#
# usage:
#   scripts/sandbox.sh check                 # can this API client use the sandbox API?
#   scripts/sandbox.sh list                  # sandboxes in the realm
#   scripts/sandbox.sh status  [host]        # one sandbox (default $SFCC_HOST)
#   scripts/sandbox.sh start   [host]        # start and wait until started
#   scripts/sandbox.sh stop    [host]
#   scripts/sandbox.sh restart [host]
#   scripts/sandbox.sh create  [ttlHours]    # new sandbox in $SFCC_REALM with OCAPI/WebDAV access for this client
#   scripts/sandbox.sh delete  <host>        # asks for confirmation unless FORCE=1
#   scripts/sandbox.sh schedule <host> [HH:MM] [start HH:MM]
#                                            # stop every day at HH:MM UTC (default 02:00), optional daily start
#   scripts/sandbox.sh unschedule <host>     # remove start and stop schedules
#
# Needs the "Sandbox API User" role on the API client (Account Manager > API
# Client > Roles, tenant filter = the realm). Without it every call returns
# 403 or an empty list; run "check" to see. See AGENTS.md "Environments".

# shellcheck source=lib.sh
source "$(dirname "$0")/lib.sh"
need curl
need python3

ods() {
    local method=$1 path=$2 data=$3 out code
    out="$(mktemp)"
    code=$(curl -s -o "$out" -w '%{http_code}' -X "$method" \
        -H "Authorization: Bearer $(sfcc_token)" -H 'Content-Type: application/json' \
        ${data:+--data "$data"} "$ODS_API$path")
    if [ "$code" -ge 400 ]; then
        log "ODS $method $path -> HTTP $code: $(head -c 400 "$out")"
        rm -f "$out"
        return 1
    fi
    cat "$out"
    rm -f "$out"
}

# host (zzgw-001) -> sandbox id
sandbox_id() {
    local host=${1:-$SFCC_HOST}
    ods GET "/sandboxes?include_deleted=false" | python3 -c '
import json,sys
host=sys.argv[1]
for s in json.load(sys.stdin).get("data") or []:
    if s.get("hostName","").startswith(host+".") or "%s-%s"%(s.get("realm"),s.get("instance"))==host:
        print(s["id"]); break' "$host"
}

show() {
    python3 -c '
import json,sys
d=json.load(sys.stdin).get("data")
for s in (d if isinstance(d,list) else [d]):
    print("%-10s %-9s %-10s %s ttl=%s autoScheduled=%s" % ("%s-%s"%(s.get("realm"),s.get("instance")), s.get("state"), s.get("id","")[:8], s.get("hostName"), s.get("eol"), s.get("autoScheduled")))'
}

wait_state() {
    local id=$1 want=$2 state i
    for i in $(seq 1 90); do
        # right after create the API can answer 404 for a few seconds
        state="$(ods GET "/sandboxes/$id" 2>/dev/null | json_get data.state 2>/dev/null)"
        log "sandbox $id state=${state:-unknown} (waiting for $want)"
        [ "$state" = "$want" ] && return 0
        case "$state" in failed|deleted) die "sandbox $id is $state" ;; esac
        sleep 20
    done
    die "sandbox $id did not reach $want in 30 minutes"
}

operation() {
    local op=$1 host=${2:-$SFCC_HOST} id
    id="$(sandbox_id "$host")"
    [ -n "$id" ] || die "sandbox $host not found (or no access; run: $0 check)"
    log "$op $host ($id)"
    ods POST "/sandboxes/$id/operations" "{\"operation\":\"$op\"}" > /dev/null || die "$op failed"
    case "$op" in
        start|restart) wait_state "$id" started ;;
        stop) wait_state "$id" stopped ;;
    esac
}

cmd=${1:-help}
case "$cmd" in
    check)
        me="$(ods GET /me)" || die "ODS API not reachable with this client"
        roles="$(printf '%s' "$me" | json_get data.roles)"
        log "client $SFCC_CLIENT_ID roles: ${roles:-none}"
        n="$(ods GET /sandboxes | python3 -c 'import json,sys;print(len(json.load(sys.stdin).get("data") or []))')"
        log "visible sandboxes: $n"
        if [ "$n" = "0" ]; then
            die "this client sees no sandboxes. Add role 'Sandbox API User' (filter: $SFCC_REALM) to API client $SFCC_CLIENT_ID in Account Manager"
        fi
        ;;
    list) ods GET /sandboxes | show ;;
    status) id="$(sandbox_id "$2")"; [ -n "$id" ] || die "sandbox ${2:-$SFCC_HOST} not found"; ods GET "/sandboxes/$id" | show ;;
    start|stop|restart) operation "$cmd" "$2" ;;
    create)
        ttl=${2:-0}
        body="$(python3 - "$SFCC_REALM" "$ttl" "$SFCC_CLIENT_ID" "$REPO_ROOT" <<'EOF'
import json, sys
realm, ttl, client, root = sys.argv[1], int(sys.argv[2]), sys.argv[3], sys.argv[4]
ocapi = json.load(open(root + "/scripts/permissions/ocapi-data-api.json"))["clients"][0]["resources"]
webdav = json.load(open(root + "/scripts/permissions/webdav-permissions.json"))["clients"][0]["permissions"]
print(json.dumps({
    "realm": realm,
    "ttl": ttl,
    "autoScheduled": False,
    "resourceProfile": "medium",
    "settings": {
        "ocapi": [{"client_id": client, "resources": ocapi}],
        "webdav": [{"client_id": client, "permissions": webdav}],
    },
}))
EOF
)"
        log "creating sandbox in realm $SFCC_REALM ttl=${ttl}h"
        resp="$(ods POST /sandboxes "$body")" || die "create failed"
        id="$(printf '%s' "$resp" | json_get data.id)"
        log "created sandbox $id"
        wait_state "$id" started
        ods GET "/sandboxes/$id" | show
        ;;
    delete)
        [ -n "$2" ] || die "usage: $0 delete <host>"
        id="$(sandbox_id "$2")"; [ -n "$id" ] || die "sandbox $2 not found"
        if [ "$FORCE" != "1" ]; then
            read -r -p "Delete sandbox $2 ($id)? This cannot be undone. Type the host to confirm: " answer
            [ "$answer" = "$2" ] || die "not confirmed"
        fi
        ods DELETE "/sandboxes/$id" > /dev/null && log "delete requested for $2"
        ;;
    schedule|unschedule)
        [ -n "$2" ] || die "usage: $0 $cmd <host> [HH:MM] [start HH:MM]"
        id="$(sandbox_id "$2")"; [ -n "$id" ] || die "sandbox $2 not found"
        if [ "$cmd" = schedule ]; then
            body="$(python3 -c '
import json, sys
days = ["MONDAY", "TUESDAY", "WEDNESDAY", "THURSDAY", "FRIDAY", "SATURDAY", "SUNDAY"]
out = {"stopScheduler": {"weekdays": days, "time": sys.argv[1] + ":00Z"}}
if len(sys.argv) > 3 and sys.argv[2] == "start":
    out["startScheduler"] = {"weekdays": days, "time": sys.argv[3] + ":00Z"}
print(json.dumps(out))' "${3:-02:00}" "$4" "$5")"
        else
            body='{"stopScheduler":null,"startScheduler":null}'
        fi
        ods PATCH "/sandboxes/$id" "$body" \
            | python3 -c 'import json,sys;d=json.load(sys.stdin)["data"];print("start:", d.get("startScheduler"));print("stop: ", d.get("stopScheduler"))' \
            || die "$cmd failed"
        log "$cmd $2 done"
        ;;
    *)
        sed -n '2,24p' "$0" | sed 's/^# \{0,1\}//'
        ;;
esac
