---
title: "sfcc-kount-360: to-do list"
type: plan
status: active
owner: brett.donahue@equifax.com
updated: 2026-12-11
related: [AGENTS.md, docs/FEATURES.md, CHANGELOG.md]
---

# To-do

## Needs you (blocking)

- [x] **Kount 360 sandbox API key** saved in `~/.config/sfcc-kount-360/env` as `K360_API_KEY` (read from zzgw-001 preferences via OCAPI, verified against login-uat). The e2e suite now also checks orders in the Kount 360 API. It is not there (only `sfcc-api-client` and `sfcc-otp` exist). The key in the SFCC export is encrypted, so it cannot be copied from zzgw-001. Get it from the Kount 360 portal (TPA-Sandbox, Admin > API Keys), then
  `security add-generic-password -s kount360-api-key -a 903594720695281 -w`
  Without it `provision-store.sh --configure` and `new-store.sh` cannot make a store that gets real decisions, and the e2e suite skips the Kount 360 read-back checks.
- [x] **WebDAV for client `9721603c...` on zzgw-001 fixed 2026-12-11.** (OCAPI works since 2026-12-11). Check the entry is under Administration > Organization > WebDAV Client Permissions and saved. Original note: It has the sandbox role but gets 403 on OCAPI and 401 on WebDAV for zzgw-001, so it cannot deploy or test there. The ODS API cannot change settings of an existing sandbox (405), and an OCAPI settings import did not take effect. In Business Manager on zzgw-001: Administration > Site Development > Open Commerce API Settings (Data, Global) and Administration > Organization > WebDAV Client Permissions, add a client entry with `scripts/permissions/*.json` and client ID `9721603c-8517-4a55-8e0e-55ea1ec88af1`. Until then the old client `c6096235...` works: `SFCC_CLIENT_ID=c6096235-cfa2-48e3-aadb-6b07b98fa2a4 scripts/...`.
- [x] **Custom Log Settings on zzgw-001** done 2026-12-11 (`kount360`, `service.kount360-pf-auth`, `service.kount360-pf-orders` at INFO; all levels written to files).
- [ ] **Custom Log Settings on new sandboxes.** A fresh store logs WARN and above only; `TestLogs` needs `kount360` at INFO (Administration > Operations > Custom Log Settings). No import or API found for it yet. Do it by hand on each new store, or find an API.
- [ ] **Review and merge PR #1** https://github.com/Kount/sfcc-kount-360/pull/1 (2 commits).
- [x] **zzgw-004** deleted 2026-12-11. Was created by the other session (`create 48`, expires 2026-12-12 22:31 UTC). Keep or `FORCE=1 scripts/sandbox.sh delete zzgw-004`.

## Release 1.0.0 (after merge)

- [ ] Date the `[1.0.0]` section in CHANGELOG.md.
- [ ] Full e2e on zzgw-001, then `scripts/build-release.sh`, tag `1.0.0` with `gh api .../git/refs`, `gh release create 1.0.0 dist/sfcc-kount-360-1.0.0.zip` (AGENTS.md "Release process"). Release notes in the Magento style; "Action Required": none for a first install.
- [ ] Jira: close KTPA-3394, 3396, 3397 (done in the PR); comment the release on epic KTPA-3393; KTPA-3401 (access) after the client and account items above.
- [ ] Old repo `sfcc_link`: README pointer to `Kount/sfcc-kount-360` for Kount 360 installs; delete the untracked spike folders (ask first).

## Done this session (2026-12-10/11)

- zzgw-003 stopped. zzgw-001 stops every day at 02:00 UTC (`scripts/sandbox.sh schedule zzgw-001 02:00`); start it with `scripts/sandbox.sh start zzgw-001` before testing.
- New store zzgw-002 built end to end by the scripts (`sandbox.sh create 24` + `provision-store.sh`): SFRA 8, demo data, cartridge, metadata, search index. Expires 2026-12-11 22:31 UTC. Checkout, outage and disabled tests pass there; decision and webhook tests need the API key.
- Script fixes found on zzgw-002: deploy retries 5xx after start; re-activation works when the code version was not active (it failed on a fresh sandbox); provision waits for a new sandbox (HTTP 521 for about 10 minutes after "started"); search index `site_scope` format; `sandbox.sh` 404 noise right after create; env file no longer overrides exported variables.
- Cartridge fixes from the feature review: orders under review held from export (new preference, default on), APPROVE never re-exports, decline message for shoppers, currency minor units. 64 unit tests; e2e on zzgw-001 passes (run 1211161517), now also checking export status and the decline page.
- `docs/FEATURES.md`: what exists, what to improve, what is possible in SFCC, priorities.
- Confluence: no SFCC/Kount pages found in Confluence search (only unrelated Salesforce CRM pages). The two pages read were the public Kount developer articles (legacy install guide, migration guide); their content is in FEATURES.md and should be replaced by the new pages.

## Next development (from docs/FEATURES.md)

1. Retry job for orders stuck in `kount360Status=ERROR` (M).
2. Split tender: per-instrument amounts instead of repeating the order total (S).
3. KHASH payment token once Kount confirms the algorithm and salt (M). Ask Kount.
4. Done: `Order.Update` handled like Shopify. Still to do: switch the zzgw-001 webhook in the Kount 360 sandbox portal to Order.Update; `Order.NotesAdd` (S).
5. Promotions/coupons and merchant custom fields (S-M).
6. Payment method map and excluded methods as preferences; DDC on more actions (S).
7. `app.kount360.decision` hook so merchants can capture/void on decision (S).
8. AVS/CVV/3DS from processor attributes (M).

## New docs (Confluence / developer.kount.com, KTPA-3403)

- [ ] Install guide for `int_kount360` (start from README.md).
- [ ] Migration from `int_kount_360_sfra` / legacy cartridges to `int_kount360`: remove old cartridges from the path, same webhook route, new preferences, `kount360HoldExportOnReview`.
- [ ] Replace the legacy "How to Implement SalesForce Commerce Cloud" article or mark it Command-only.
