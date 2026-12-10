#!/bin/bash
# Small helpers for working on a sandbox.
#
# usage:
#   scripts/sfcc.sh token                     # print an OCAPI/WebDAV access token
#   scripts/sfcc.sh job <jobId> [json]        # run a job and wait
#   scripts/sfcc.sh webhook-job <siteId>      # run Kount360PF-ProcessWebhookQueue-<siteId> now
#   scripts/sfcc.sh orders <siteId>           # recent orders with Kount fields (needs kount360_devtools)
#   scripts/sfcc.sh logs [pattern] [lines]    # tail today's kount360 custom log (default pattern: custom-kount360)
#   scripts/sfcc.sh log-files                 # list log files
#   scripts/sfcc.sh code-versions             # list code versions
#
# env: SFCC_HOST (default zzgw-001)

# shellcheck source=lib.sh
source "$(dirname "$0")/lib.sh"

case "${1:-help}" in
    token) sfcc_token; echo ;;
    job) body=${3:-'{}'}; run_job "$2" "$body" ;;
    webhook-job) run_job "Kount360PF-ProcessWebhookQueue-$2" ;;
    orders)
        run_job "Kount360Dev-DumpOrders-$2" > /dev/null || die "dump job failed (is kount360_devtools deployed and its job imported?)"
        webdav GET "/Impex/src/kount360dev/orders-$2.json"
        ;;
    log-files)
        webdav PROPFIND /Logs -H 'Depth: 1' | grep -o '<displayname>[^<]*' | sed 's/<displayname>//' | sort
        ;;
    logs)
        pattern=${2:-custom-kount360}
        lines=${3:-100}
        day=$(date -u +%Y%m%d)
        files=$(webdav PROPFIND /Logs -H 'Depth: 1' | grep -o '<displayname>[^<]*' | sed 's/<displayname>//' | grep "$pattern" | grep "$day" | sort)
        [ -n "$files" ] || die "no log file matching $pattern for $day"
        for f in $files; do
            echo "== $f"
            webdav GET "/Logs/$f" | tail -n "$lines"
        done
        ;;
    code-versions)
        ocapi GET /code_versions | python3 -c 'import json,sys;[print(("* " if c["active"] else "  ")+c["id"], ",".join(c.get("cartridges") or [])) for c in json.load(sys.stdin)["data"]]'
        ;;
    *) sed -n '2,13p' "$0" | sed 's/^# \{0,1\}//' ;;
esac
