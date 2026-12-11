# AGENTS.md: working on sfcc-kount-360

Instructions for AI agents and developers. Merchant install docs are in [README.md](README.md).

## Repository map

| Path | What |
|---|---|
| `cartridges/int_kount360/` | The cartridge. SFCC server-side JavaScript (ES5, Rhino engine) |
| `metadata/site_template/` | Site import: custom attributes, webhook queue custom object, services, job, default preferences. `SITEID` is a placeholder |
| `test/unit/` | Unit tests. Node's built-in runner, no npm packages |
| `test/e2e/` | Go end-to-end suite against a real sandbox and the Kount 360 sandbox. Standard library only |
| `tools/kount360_devtools/` | Dev-only cartridge: a job that dumps orders to WebDAV so tests can read them. Never shipped |
| `scripts/` | Sandbox, deploy, metadata, preferences, provisioning and release scripts |
| `CHANGELOG.md` | Release notes, Keep a Changelog format |

## Local setup

- Node 18 or later (unit tests). No `npm install` needed.
- Go 1.24 or later (e2e suite).
- Google Chrome at `/Applications/Google Chrome.app` (device data collector test; set `CHROME` to override, or `E2E_DDC=0` to skip).
- `gh` logged in, with a GitHub account linked to Commerce Cloud (only for `scripts/provision-store.sh`, which downloads SFRA and demo data from Salesforce's private org).
- An Account Manager API client with OCAPI and WebDAV access on the sandbox (see [Environments](#environments)).
- Local settings in `~/.config/sfcc-kount-360/env` (chmod 600, never committed). Both the scripts and the e2e suite read it:

  ```
  SFCC_CLIENT_ID=<Account Manager API client ID>
  SFCC_HOST=zzgw-001
  SFCC_REALM=zzgw
  K360_CLIENT_ID=903594720695281
  K360_API_KEY=<Kount 360 TPA-Sandbox API key>
  ```

  `K360_API_KEY` is the Kount 360 sandbox key. It lives only in this local file, never in the repo (the repo is public). `set-preferences.sh ... kount360APIKey=@keychain` and the e2e suite read it from here first.

- Secrets live in the macOS Keychain, never in files or the repo:

  | Keychain item | Used for |
  |---|---|
  | service `sfcc-api-client`, account = `SFCC_CLIENT_ID` | API client secret (or env `SFCC_CLIENT_SECRET`) |

  Add one with `security add-generic-password -s <service> -a <account> -w` (it prompts for the value).
- The real Kount 360 webhook public key (base64) in `~/.config/sfcc-kount-360/kount360-webhook-public-key.b64`. The e2e suite restores it after its webhook tests. It is a public key, but keep it out of the repo anyway.

## Unit tests

```bash
npm test                 # same as: node --test test/unit/*.test.js
```

Fast (under a second), offline, and required before every commit. `test/unit/helpers/sfcc.js` loads cartridge modules with SFCC APIs (`dw/...`) replaced by stubs and records log lines, so tests can assert on logging. Any `dw/...` module a test does not stub throws, which keeps missing stubs obvious.

Lint uses the repo `.eslintrc.json` (airbnb-base/legacy, ES5). ESLint is not vendored; if you have it, run `eslint cartridges tools test`.

## End-to-end suite: how to run it (AI instructions)

The suite places real orders on a sandbox storefront and checks the results in SFCC, in the Kount 360 sandbox and in the cartridge logs. It changes site preferences while it runs and restores them at the end. Run it after any change to the cartridge or metadata, and before every release.

### 1. Preflight

```bash
scripts/sandbox.sh status          # sandbox must be "started" (needs the Sandbox API role, see Environments)
curl -s -o /dev/null -w '%{http_code}\n' https://zzgw-001.my.commercecloud.salesforce.com/on/demandware.store/Sites-RefArchGlobal-Site/en_GB/Home-Show
```

A `200` or `301` is fine. A `5xx` or no answer means the sandbox is stopped or broken: run `scripts/sandbox.sh start`, or ask a human to start it in Control Center. Do not try to fix the store from inside the test.

### 2. Deploy the code under test

```bash
scripts/deploy.sh --with-devtools --activate       # cartridge + dev order-dump cartridge, re-activates the code version
scripts/import-metadata.sh --devtools --keep-preferences RefArchGlobal   # only when metadata/ changed
```

`--activate` is needed whenever `hooks.json`, `caches.json` or `steptypes.json` changed. It is harmless otherwise.

### 3. Run

```bash
cd test/e2e
E2E=1 go test -v -count=1 -timeout 30m .
```

It takes about 2 minutes. Without `E2E=1` the tests skip, so `go test ./...` and `go vet ./...` are safe anywhere. Run one test with `-run TestWebhooks`. `TestLogs` depends on orders from the earlier tests, so run it only in a full run.

Environment overrides (all optional): `SFCC_HOST`, `SFCC_SITE` (RefArchGlobal), `SFCC_LOCALE` (en_GB), `SFCC_COUNTRY` (GB), `SFCC_SHIP_METHOD` (GBP001), `SFCC_MASTER_PID` and `SFCC_VARIANT_QUERY` (product to buy), `E2E_DDC=0` (skip Chrome), `E2E_RESULTS` (log folder), `K360_API_KEY` (adds read-back checks against the Kount 360 API).

### 4. What the tests cover

| Test | Cases |
|---|---|
| `TestCheckoutDecisions` | approve (with device data collected in headless Chrome, device matched in Kount), review, decline (order FAILED, shopper redirected with `err=kount360`) |
| `TestOutage` | Orders service disabled: fail-closed (placed, NOT CONFIRMED, ERROR), fail-open (placed, CONFIRMED, ERROR) |
| `TestDisabled` | Integration off: no collector, no Kount call, order placed normally even with a "decline" email |
| `TestWebhooks` | tampered, expired and unsigned webhooks get 403; unknown event type and unknown order are ignored; REVIEW to APPROVE, REVIEW to DECLINE, APPROVE to DECLINE and APPROVE to HOLD are applied (`Order.StatusChange`); `Order.Update` REVIEW to APPROVE is applied and a change away from a final APPROVE is ignored; a redelivered event (before and after the job) and an older out-of-order event do not change the order; webhooks switched off are accepted but not queued |
| `TestLogs` | The cartridge wrote the expected `event=` lines for this run, with no card numbers or API keys in the log |

The Kount 360 sandbox client (TPA-Sandbox, 903594720695281) decides by email: addresses starting with `review` get REVIEW, `decline` get DECLINE, anything else APPROVE. Each run uses unique emails (`<decision>.e2e<runId>.<case>@example.com`).

During the run the suite uploads its own webhook signing key (generated per run) as `kount360WebhookPublicKey`. At the end it restores the real key from `~/.config/sfcc-kount-360/kount360-webhook-public-key.b64`. If that file is missing it prints a WARNING: real portal webhooks are then rejected until someone sets the key again.

### 5. Reading the result

- `ok` at the end, and `run ... finished: exit=0`, means pass. Report the run ID and the number of tests.
- Every step is also written to `test/e2e/results/run-<runId>.log`: requests, PlaceOrder responses, the order dump JSON, and the cartridge log lines for this run. Read it before guessing.
- Cartridge logs: `scripts/sfcc.sh logs custom-kount360 200`. Script errors: `scripts/sfcc.sh logs error 100`.

| Failure | Usual cause |
|---|---|
| `PREFLIGHT FAILED: storefront not reachable / HTTP 5xx` | Sandbox stopped, or no active code version. Start it; do not change code |
| `OCAPI ... HTTP 403` | API client lacks OCAPI permissions on this sandbox (Environments, step 3) |
| `Kount360Dev-DumpOrders-... failed` | `kount360_devtools` not deployed or its job not imported: step 2 with `--with-devtools` / `--devtools` |
| `PlaceOrder did not return JSON` | Script error on the server. Check `scripts/sfcc.sh logs error`. The SFCC engine rejects some valid JavaScript (see Coding rules) |
| `Product-Variation returned no product id` | Search index or demo data missing: `scripts/sfcc.sh job sfcc-search-index-product-full-update '{"site_scope":["RefArchGlobal"]}'` |
| `has no kount360DeviceId` | Collector did not run (Chrome missing or blocked), or client ID mismatch |
| `log line missing` | Custom Log Settings: `kount360` must be INFO. Logs can lag a few seconds; the test waits 90 s |

A failure in a test that you did not touch is still a failure. Report it with the run log; do not mark it as flaky without evidence.

## Coding rules for the cartridge

- SFCC runs ES5 on Rhino: use `var`, `function`, no arrow functions, no `let`/`const`, no template strings, no classes.
- **Never put `return` or `break` inside a `while` loop.** The SFCC engine failed to compile a module with that pattern (`IllegalStateException: Stack underflow`, reported at SFRA `helpers/hooks.js` and not catchable). Use a flag or `if/else`. Node does not catch this, so only the e2e suite proves a change compiles.
- `require('*/cartridge/...')` for cartridge modules so merchants can override them.
- Changes to `hooks.json`, `caches.json` or `steptypes.json` need the code version re-activated (`scripts/deploy.sh --activate`).
- `OrderMgr.searchOrders` uses the order search index, which lags and skips CREATED/FAILED orders unless the query names the status. Use `OrderMgr.getOrder` when you know the number.
- Every new behavior needs a unit test, and an e2e case when it touches checkout, webhooks or the job.

### Logging rules

Log through `cartridge/scripts/kount360/logger.js`: `var log = require('*/cartridge/scripts/kount360/logger').get('<area>'); log.info('<area>.<event>', { field: value });`

- One event per line, named `<area>.<what-happened>` (for example `checkout.result`, `webhook.rejected`). Areas: `checkout`, `client`, `ddc`, `webhook`, `events`, `job`, `config`.
- Always include the identifiers that connect the line to an order: `orderNo` / `merchantOrderId`, `kountOrderId`, `eventId`, `queueKey`.
- Include timings (`ms`) for remote calls, and a `hint` field on warnings and errors that tells the merchant what to check.
- Levels: `error` = something failed and needs action; `warn` = degraded (outage handled, data missing, rejected webhook); `info` = one line per checkout, webhook and job run; `debug` = detail.
- Never log secrets, card numbers or full personal data. Fields whose names end in apiKey, publicKey, privateKey, token, secret, password, authorization or signature are masked automatically. Full bodies only go through `client.maskPayload` and only when `kount360LogPayloads` is on.
- When you add an event, add it to the README troubleshooting table if a merchant would search for it, and assert it in `TestLogs` when it is part of a tested flow.

## Environments

| Sandbox | Use |
|---|---|
| `zzgw-001` | Clean SFRA 8.0.0 + demo data + `int_kount360`, site RefArchGlobal (en_GB, GB, GBP001). The e2e target. Code version `sfra_8_0_0_k360` |
| `zzgw-003` | Older comparison store: legacy cartridges 22.10.0 on site RefArch, `int_kount360` on RefArchGlobal. Not used by the suite |

Hosts: `https://<sandbox>.dx.commercecloud.salesforce.com` for Business Manager, OCAPI and WebDAV; `https://<sandbox>.my.commercecloud.salesforce.com` for the storefront and webhooks (the dx host redirects storefront requests, and POSTs must go to `my`).

Kount 360 webhook URL for zzgw-001 (set in the Kount 360 sandbox portal):
`https://zzgw-001.my.commercecloud.salesforce.com/on/demandware.store/Sites-RefArchGlobal-Site/en_GB/Kount360-Webhook`

### 1. Accounts and roles

Use a shared team account, not a personal one, so access does not end when a person leaves (planned: `tpa.idf@equifax.com`). In Account Manager (https://account.demandware.com), as an Account Administrator:

1. User: roles **Business Manager Administrator** (filter: the sandboxes, for example `zzgw_001`, `zzgw_003`) and **Sandbox API User** (filter: realm `zzgw`). Add **Account Administrator** and **API Administrator** to at least two people.
2. API client (API Client > Add): name it for the team (for example `kount-sfcc-tpa`), auth method `client_secret_basic`, default scopes, and under **Roles** add **Sandbox API User** with tenant filter `zzgw` (realm). That role is what lets `scripts/sandbox.sh` start, stop and create sandboxes; without it the sandbox API returns `roles: []` and an empty list.
   Also set **Default Scopes** (OpenID Connect section) to `mail roles tenantFilter`, one per line. Without `roles` and `tenantFilter` the token carries no roles, so the sandbox API returns `roles: []` and an empty list even when the role is assigned. Verified 2026-12-10: after adding them, `sandbox.sh check` reports `CCDX_SBX_USER` and the visible sandboxes. The role filter can list sandbox hosts (`zzgw-001.dx.commercecloud.salesforce.com`); select the realm-wide `{SANDBOXES}.ccdx.zzgw.demandware.net` entry too if the client must see sandboxes created later. Save the secret in the Keychain (Local setup).
3. Check: `scripts/sandbox.sh check`.

### 2. Start, stop, status (scripted)

```bash
scripts/sandbox.sh list
scripts/sandbox.sh status zzgw-001
scripts/sandbox.sh start zzgw-001     # waits until started (several minutes)
scripts/sandbox.sh stop zzgw-001
```

Without the role, use Control Center (https://controlcenter.commercecloud.salesforce.com/): realm zzgw > the sandbox > Start/Stop.

### 3. A brand new store

One command (needs the Sandbox API User role and scopes from step 1, Nexus access, `gh` login, and the Kount 360 API key in the Keychain):

```bash
scripts/new-store.sh                  # new sandbox that expires in 48 hours, SFRA + demo data + int_kount360 + styled storefront
scripts/new-store.sh --ttl 24 --e2e   # shorter life, and run the e2e suite at the end
```

It creates the sandbox (retrying failed creates), runs `provision-store.sh --assets --configure` on it, prints the host and URLs, and deletes the sandbox if provisioning fails (`--keep-on-failure` to keep it). The ODS API removes the sandbox when its TTL ends, so there is nothing to clean up. Takes 30 to 60 minutes. Still manual: Custom Log Settings (`kount360` = INFO) and the Kount 360 portal webhook.

What we learned about the ODS API (2026-12-10):

- `settings` on create must contain both `ocapi` and `webdav`, each non-empty (HTTP 400 otherwise). Permissions can only be set at creation: there is no endpoint to add them later (PUT/POST/PATCH on the sandbox or `/settings` ignore or reject them). A sandbox created without them is unusable to this client.
- Creation fails now and then for no stated reason (`state=failed`, no message), both after about 40 s and about 5 minutes. A retry with the same request worked. `new-store.sh` deletes the failed sandbox and retries up to 3 times.
- A new sandbox reports `started` a few minutes before OCAPI answers; `provision-store.sh` waits for that.
- A new sandbox has one code version, `version1`, already active. Deploy handles it.
- `zzgw-003` was found stopped on 2026-12-10 without anyone stopping it; check `scripts/sandbox.sh list` before relying on it.
- The realm's sandbox limit is not known (3 coexisted in testing, instance numbers 001 to 004 were used). Ask Salesforce for the quota, and delete test sandboxes you no longer need.

Individual steps (needs the Sandbox API User role on the API client):

```bash
scripts/sandbox.sh create 0                  # new sandbox in realm zzgw, no expiry; grants this client OCAPI + WebDAV
SFCC_HOST=zzgw-00N scripts/provision-store.sh --configure
```

`provision-store.sh` deploys stock SFRA (`SFRA_VERSION`, default v8.0.0) with `int_kount360` and `kount360_devtools` into a new code version, imports Salesforce's demo data, puts `int_kount360` first on the cartridge path of RefArch and RefArchGlobal, imports the Kount metadata, rebuilds the search index and, with `--configure`, sets the Kount 360 preferences (API key from the Keychain). It prints the webhook URL to enter in the Kount 360 portal. It runs for 20 to 40 minutes, mostly the demo-data import. By default SFRA's compiled client JS/CSS is not built, so the storefront looks unstyled; checkout and the tests work. To build them, see [Building SFRA client assets](#building-sfra-client-assets-npm-through-nexus).

Manual (no Sandbox API role):

1. Control Center > realm zzgw > Create sandbox (or reset an existing one). Wait until it is started.
2. Business Manager on the new sandbox > Administration > Site Development > Open Commerce API Settings, type **Data**, context **Global**: paste `scripts/permissions/ocapi-data-api.json` with `client_id` set to your API client. Save.
3. Administration > Organization > WebDAV Client Permissions: paste `scripts/permissions/webdav-permissions.json` with the same `client_id`. Save.
4. Administration > Operations > Custom Log Settings: add log category `kount360` at INFO.
5. `SFCC_HOST=zzgw-00N scripts/provision-store.sh --configure`
6. Kount 360 sandbox portal > webhooks: point the webhook at the URL the script printed. Save the portal's public key in `~/.config/sfcc-kount-360/kount360-webhook-public-key.b64`, then set it with `scripts/set-preferences.sh RefArchGlobal kount360WebhookPublicKey=@file:$HOME/.config/sfcc-kount-360/kount360-webhook-public-key.b64`.
7. Run the e2e suite with `SFCC_HOST=zzgw-00N`.

### Building SFRA client assets (npm through Nexus)

Stock SFRA ships without compiled client JS/CSS/fonts. Building them needs about 1,100 npm packages. On the Equifax network `registry.npmjs.org` and `pypi.org` are blocked (Netskope "WEB OSS Blocklist"), but the internal Nexus mirror works:

- npm: `https://nrm.us.equifax.com/repository/efxnpm/`
- PyPI: `https://nrm.us.equifax.com/repository/pypiregistry/simple/`

Worked on SFRA 8.0.0 (2026-12-10), taking about 25 minutes of trial and error:

1. In a scratch copy of the SFRA checkout (not the repo): `npm install --registry=https://nrm.us.equifax.com/repository/efxnpm/ --no-audit --no-fund --ignore-scripts`. Do not use `npm ci`: the lockfile pins versions the firewall has quarantined.
2. The mirror sits behind a firewall that returns `403 ... Requested item is quarantined` for some versions, in practice very recent patch releases. Seen so far: `brace-expansion` 2.1.0, `qs` 6.5.5/6.5.6/6.17.2, `cli-table` up to 0.2.0, `@babel/*` 7.29.18, `electron-to-chromium` 1.5.503 to 1.5.505, `node-releases` 2.0.68/2.0.69, `schema-utils` 4.8.7, `undici` 6.29.2, `ws` 7.5.15/8.23.2, `array-includes` 3.2.1, `lru-cache` 11.6.0, `sass` 1.109.0, `allure-commandline` 2.46.2. The list changes over time.
3. Fix each one by pinning the next older version that is not quarantined, in `package.json` of the scratch copy:
   - transitive package: add to `overrides`, keyed by the dependents' **range**, not the exact version. `"qs@>=6.0.0": "6.17.1"` works; `"qs@6.17.2": "6.17.1"` is silently ignored and the install fails on the same file forever.
   - direct dependency (`sass`, `allure-commandline`): change its version in `devDependencies`. An override on a direct dependency fails with `EOVERRIDE`.
   - delete `package-lock.json` first so old pins do not win.
   - for a package whose older versions are all quarantined (`cli-table`), pick a newer one in the same line (`0.3.11`).
4. `npm run compile:js && npm run compile:scss && npm run compile:fonts` (about 1 minute, about 17 MB under `cartridges/app_storefront_base/cartridge/static`).
5. Deploy `app_storefront_base` again into the code version, for example `scripts/deploy.sh --code-version sfra_8_0_0_k360 <scratch>/cartridges/app_storefront_base`. Deploy replaces the cartridge folder, so the static files must be in the upload. Check `.../static/default/css/global.css` returns 200 over WebDAV.
6. The build is not the exact SFRA lockfile (older patch versions). Fine for a test sandbox; never commit that lockfile or ship it as a build.

Verified on zzgw-001: assets served, `Home-Show` 200, scripted checkout order placed. Not yet checked in a browser.

### Other helpers

```bash
scripts/sfcc.sh code-versions
scripts/sfcc.sh orders RefArchGlobal | python3 -m json.tool | head -60
scripts/sfcc.sh webhook-job RefArchGlobal            # apply queued webhooks now
scripts/sfcc.sh logs custom-kount360 200
scripts/set-preferences.sh RefArchGlobal kount360FailOpen=false kount360LogPayloads=true
```

Script steps are logged with timestamps to stderr and to `logs/scripts-YYYYMMDD.log` (git-ignored).

## Release process

There is no CI/CD and no formal release process; we decided not to build pipelines until there is a regular release cadence and real customers. A release is a reviewed merge to `main` followed by a manual, tagged GitHub release. Merchants download the zip from the release page.

### Versioning

- Semantic versioning, tags without a `v` prefix: `1.0.0`, `1.0.1`, `1.1.0` (same style as Kount/sfcc_link and Kount/magento2-kount-360).
- Patch: fixes only. Minor: new features or settings, backward compatible. Major: anything that needs merchant action beyond importing the new metadata (renamed preferences, removed attributes, new required settings).
- The version lives in two places that must match: `package.json` and `cartridges/int_kount360/cartridge/scripts/kount360/version.js` (it is written to every log line). A unit test checks they match.

### Before merging the release PR

1. On a branch, update both version files and move the `[Unreleased]` entries in `CHANGELOG.md` into `## [x.y.z] - YYYY-MM-DD`.
2. `npm test` passes.
3. Deploy to zzgw-001 and run the full e2e suite (steps above). It must pass; keep the run ID.
4. If metadata changed, import it on zzgw-001 with `scripts/import-metadata.sh` and say in the changelog what merchants must import.
5. Open the PR. The description lists the e2e run ID and result. One reviewer approves. Merge to `main`.

### After merging: tag and publish

```bash
git checkout main && git pull
npm test
scripts/build-release.sh                      # checks versions + changelog + clean tree, builds dist/sfcc-kount-360-x.y.z.zip
git tag -a x.y.z -m "x.y.z"
git push origin x.y.z
gh release create x.y.z dist/sfcc-kount-360-x.y.z.zip --title "x.y.z" --notes-file <notes.md>
```

Release notes follow the Magento 2 plugin style: short sections **What's New**, **Checkout**, **Webhooks**, **Logging**, **Bug Fixes**, and **Action Required** for anything a merchant must do (metadata import, new preference). Copy from the CHANGELOG section and write it for merchants.

If `git push` is blocked on your network, push the tag with the API instead: `gh api repos/Kount/sfcc-kount-360/git/refs -f ref=refs/tags/x.y.z -f sha=$(git rev-parse x.y.z^{commit})` (lightweight tag), then `gh release create` as above.

### Salesforce B2C Commerce conventions followed

- Cartridge named `int_<vendor>` with its own `<cartridge>.properties`, `hooks.json`, `steptypes.json` and `caches.json`. Works through SFRA hooks; no SFRA controllers are replaced, so merchant customizations of checkout keep working.
- Metadata shipped as a `site_template` import with a `SITEID` placeholder, like Salesforce LINK cartridges.
- Preferences grouped in one custom preference group; secrets stored as password-type preferences.
- Release zip contains only what a merchant installs: `cartridges/`, `metadata/site_template/`, `README.md`, `CHANGELOG.md`.

## Jira

Epic KTPA-3393 (SFCC: standalone Kount 360 cartridge). Branch names start with the Jira key, for example `KTPA-3394-standalone-cartridge`.
