#!/bin/bash
# Build a clean test store on a sandbox: stock SFRA + Salesforce demo data + int_kount360.
# This is how zzgw-001 was built. Run it on a new or reset sandbox.
#
# usage: scripts/provision-store.sh [--skip-sfra] [--skip-data] [--assets] [--configure]
#
#   1. downloads SFRA ($SFRA_VERSION, default v8.0.0) and the demo data from Salesforce's
#      private GitHub org (needs a GitHub login linked to Commerce Cloud; see AGENTS.md)
#   2. uploads SFRA + int_kount360 + kount360_devtools into code version $SFCC_CODE_VERSION
#      (default sfra_8_0_0_k360) and activates it
#   3. imports the demo data (without its ocapi-settings, which would replace our API access)
#   4. puts int_kount360 first on the cartridge path of $SITES (default "RefArch RefArchGlobal")
#   5. imports the Kount metadata and the dev order-dump job for each site
#   6. rebuilds the product search index
#   --assets: build SFRA's compiled client JS/CSS first (scripts/build-sfra-assets.sh, npm through
#      Nexus; cached) so the storefront is styled. Without it the storefront is unstyled.
#   7. --configure: turns Kount 360 on for each site with the sandbox client and the API key
#      from Keychain (see set-preferences.sh), webhooks on with the public key in
#      $K360_WEBHOOK_PUBLIC_KEY_FILE
#
# Without --assets SFRA's compiled client JS/CSS is not built, so the storefront is unstyled.
# Scripted checkout and the e2e suite do not need it.
#
# env: SFCC_HOST (default zzgw-001), SFRA_VERSION, SFCC_CODE_VERSION, SITES, K360_CLIENT_ID

# shellcheck source=lib.sh
source "$(dirname "$0")/lib.sh"
need gh
need git
need zip

SFRA_VERSION="${SFRA_VERSION:-v8.0.0}"
SFCC_CODE_VERSION="${SFCC_CODE_VERSION:-sfra_$(echo "${SFRA_VERSION#v}" | tr . _)_k360}"
SITES="${SITES:-RefArch RefArchGlobal}"
K360_CLIENT_ID="${K360_CLIENT_ID:-903594720695281}"
CACHE="${K360_CACHE:-$HOME/.cache/sfcc-kount-360}"
skip_sfra=0
skip_data=0
configure=0
assets=0
for a in "$@"; do
    case "$a" in
        --skip-sfra) skip_sfra=1 ;;
        --skip-data) skip_data=1 ;;
        --configure) configure=1 ;;
        --assets) assets=1 ;;
        -h|--help) sed -n '2,28p' "$0" | sed 's/^# \{0,1\}//'; exit 0 ;;
        *) die "unknown option $a" ;;
    esac
done

log "provisioning $SFCC_HOST: SFRA $SFRA_VERSION, code version $SFCC_CODE_VERSION, sites: $SITES"
# a new sandbox answers 5xx for several minutes after it reports "started"
for i in $(seq 1 20); do
    code=$(curl -s -o /dev/null -w '%{http_code}' -H "Authorization: Bearer $(sfcc_token)" "$(dx_host)/s/-/dw/data/$SFCC_OCAPI_VERSION/code_versions")
    case "$code" in 5*) log "OCAPI on $SFCC_HOST: HTTP $code, waiting ($i/20)"; sleep 30 ;; *) break ;; esac
done
[ "$code" = "200" ] || die "OCAPI not usable on $SFCC_HOST (HTTP $code). Is the sandbox started, and are scripts/permissions/*.json installed in Business Manager? See AGENTS.md"

mkdir -p "$CACHE"
sfra="$CACHE/sfra-$SFRA_VERSION"
if [ ! -d "$sfra/cartridges/app_storefront_base" ]; then
    log "downloading SFRA $SFRA_VERSION"
    gh repo clone SalesforceCommerceCloud/storefront-reference-architecture "$sfra" -- --depth 1 --branch "$SFRA_VERSION" -q \
        || die "cannot clone SFRA. Link your GitHub account to Commerce Cloud and authorize the gh token for SSO (AGENTS.md)"
fi

if [ $assets -eq 1 ]; then
    # compiled client JS/CSS/fonts; the build is cached per SFRA version, so only the first store pays for it
    sfra="$("$REPO_ROOT/scripts/build-sfra-assets.sh" "$sfra")" || die "SFRA asset build failed (re-run without --assets for an unstyled storefront)"
fi

if [ $skip_sfra -eq 0 ]; then
    "$REPO_ROOT/scripts/deploy.sh" --code-version "$SFCC_CODE_VERSION" --with-devtools --activate \
        "$sfra/cartridges/app_storefront_base" "$sfra/cartridges/bm_app_storefront_base" "$sfra/cartridges/modules" \
        || die "deploy failed"
fi

if [ $skip_data -eq 0 ]; then
    data="$CACHE/storefrontdata"
    if [ ! -d "$data/demo_data_sfra" ]; then
        log "downloading Salesforce demo data"
        gh repo clone SalesforceCommerceCloud/storefrontdata "$data" -- --depth 1 -q || die "cannot clone storefrontdata"
    fi
    work="$(mktemp -d)"
    cp -R "$data/demo_data_sfra" "$work/demo_data_sfra"
    rm -rf "$work/demo_data_sfra/ocapi-settings"
    (cd "$work" && find . -name .DS_Store -delete && zip -qr demo_data_sfra.zip demo_data_sfra)
    log "importing demo data ($(du -h "$work/demo_data_sfra.zip" | cut -f1)); takes several minutes"
    JOB_POLLS=400 site_import "$work/demo_data_sfra.zip"
    rm -rf "$work"
fi

for s in $SITES; do
    ocapi POST "/sites/$s/cartridges" '{"name":"int_kount360","position":"first"}' > /dev/null \
        && log "cartridge path $s: int_kount360 first" \
        || log "WARN: could not add int_kount360 to $s (already there, or site missing)"
done

# shellcheck disable=SC2086
"$REPO_ROOT/scripts/import-metadata.sh" --devtools $SITES || die "metadata import failed"

log "rebuilding product search index"
# OCAPI v23_2 wants site_scope as a plain array of site IDs (an object with named_sites is rejected)
sites_json="$(python3 -c 'import json,sys;print(json.dumps({"site_scope":sys.argv[1:]}))' $SITES)"
JOB_POLLS=200 run_job sfcc-search-index-product-full-update "$sites_json" > /dev/null || log "WARN: search index job failed; category pages may return 500"

if [ $configure -eq 1 ]; then
    for s in $SITES; do
        args=(kount360Enabled=true kount360Environment=SANDBOX "kount360ClientId=$K360_CLIENT_ID" kount360APIKey=@keychain kount360FailOpen=false)
        if [ -n "$K360_WEBHOOK_PUBLIC_KEY_FILE" ]; then
            args+=(kount360WebhooksEnabled=true "kount360WebhookPublicKey=@file:$K360_WEBHOOK_PUBLIC_KEY_FILE")
        fi
        "$REPO_ROOT/scripts/set-preferences.sh" "$s" "${args[@]}" || die "preferences for $s failed"
    done
fi

for s in $SITES; do
    log "storefront: $(my_host)/on/demandware.store/Sites-$s-Site"
    log "webhook URL for the Kount 360 portal: $(my_host)/on/demandware.store/Sites-$s-Site/$( [ "$s" = RefArchGlobal ] && echo en_GB || echo en_US )/Kount360-Webhook"
done
log "done. Next: scripts/set-preferences.sh (if not --configure), then the e2e suite (AGENTS.md)"
