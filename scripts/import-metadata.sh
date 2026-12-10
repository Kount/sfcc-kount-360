#!/bin/bash
# Import the cartridge metadata (metadata/site_template) for one or more sites,
# optionally with site preferences.
#
# usage: scripts/import-metadata.sh [--devtools] <siteId> [siteId ...]
#
#   Replaces the SITEID placeholder, imports custom attributes, the webhook
#   queue custom object, services, the webhook job and default preferences
#   (integration off). Safe to re-run: existing preference values are only
#   overwritten for the defaults listed in sites/SITEID/preferences.xml, so
#   use --keep-preferences on a configured store.
#
#   --devtools          also import the dev-only order dump job (Kount360Dev-DumpOrders-<site>)
#   --keep-preferences  do not import sites/SITEID/preferences.xml
#
# env: SFCC_HOST

# shellcheck source=lib.sh
source "$(dirname "$0")/lib.sh"
need zip

devtools=0
keep=0
sites=()
while [ $# -gt 0 ]; do
    case "$1" in
        --devtools) devtools=1 ;;
        --keep-preferences) keep=1 ;;
        -h|--help) sed -n '2,17p' "$0" | sed 's/^# \{0,1\}//'; exit 0 ;;
        *) sites+=("$1") ;;
    esac
    shift
done
[ ${#sites[@]} -gt 0 ] || die "usage: $0 [--devtools] [--keep-preferences] <siteId> ..."

work="$(mktemp -d)"
trap 'rm -rf "$work"' EXIT
name="k360_metadata_$(date +%s)"
root="$work/$name"
mkdir -p "$root/meta" "$root/sites"
cp "$REPO_ROOT"/metadata/site_template/meta/*.xml "$root/meta/"
cp "$REPO_ROOT/metadata/site_template/services.xml" "$root/"

python3 - "$REPO_ROOT" "$root" "$devtools" "$keep" "${sites[@]}" <<'EOF'
import os, re, sys
repo, root, devtools, keep, sites = sys.argv[1], sys.argv[2], sys.argv[3] == "1", sys.argv[4] == "1", sys.argv[5:]
tpl = open(repo + "/metadata/site_template/jobs.xml").read()
body = re.search(r"(<job .*</job>)", tpl, re.S).group(1)
jobs = [body.replace("SITEID", s) for s in sites]
if devtools:
    dev = open(repo + "/tools/kount360_devtools/metadata/jobs_RefArch/jobs.xml").read()
    dbody = re.search(r"(<job .*</job>)", dev, re.S).group(1)
    jobs += [dbody.replace("RefArch", s) for s in sites]
head = tpl[: tpl.index("<job ")]
open(root + "/jobs.xml", "w").write(head + "\n    ".join(jobs) + "\n</jobs>\n")
if not keep:
    prefs = open(repo + "/metadata/site_template/sites/SITEID/preferences.xml").read()
    for s in sites:
        os.makedirs(root + "/sites/" + s, exist_ok=True)
        open(root + "/sites/%s/preferences.xml" % s, "w").write(prefs)
EOF
[ "$(grep -c 'RefArch"' "$REPO_ROOT/tools/kount360_devtools/metadata/jobs_RefArch/jobs.xml")" -ge 1 ] || die "devtools job template changed; update this script"

(cd "$work" && zip -qr "$name.zip" "$name")
log "importing metadata for sites: ${sites[*]} (devtools=$devtools keepPreferences=$keep)"
site_import "$work/$name.zip"
log "done"
