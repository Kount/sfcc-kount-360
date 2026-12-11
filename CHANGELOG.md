# Changelog

All notable changes to this project are documented here. The format follows
[Keep a Changelog](https://keepachangelog.com/en/1.1.0/) and versions follow
[Semantic Versioning](https://semver.org/).

## [Unreleased]

## [1.0.0] - unreleased

First release of the standalone Kount 360 cartridge `int_kount360`. It replaces the
`int_kount_360_sfra` overlay from Kount/sfcc_link for new installs and does not need
the legacy Command cartridges.

### Added
- SFRA checkout hooks (`app.post.auth`, `app.fraud.detection`): Orders API v2 risk
  inquiry after authorization; APPROVE places and confirms, REVIEW places Not Confirmed,
  DECLINE fails the order.
- Fail-open / fail-closed setting for Kount 360 outages.
- Refused payments reported to Kount 360 without a risk inquiry.
- Device data collector on Checkout-Begin.
- Webhook endpoint `Kount360-Webhook` with RSA-PSS signature and timestamp checks,
  a queue, and job `Kount360PF-ProcessWebhookQueue-<site>` running every 5 minutes.
- `Order.Update` webhooks handled like Kount's hosted Shopify integration: only
  `order.riskInquiry.decision` changes, never away from a final APPROVE/DECLINE,
  `GUIDANCE_UNSPECIFIED` ignored. `Order.StatusChange` still accepted.
- Webhook events de-duplicated by event ID and applied in event-date order; failing
  queue records retried up to `MaxAttempts` (default 10), then parked.
- Orders placed for review (REVIEW, or Kount 360 unavailable while fail-closed) are held
  from export (Not Exported) until Kount 360 approves them; preference
  `kount360HoldExportOnReview` (default on). A webhook approval never re-exports an
  order that was already exported.
- Shopper message for declined orders (`message.error.kount360` in `error.properties`).
- Amounts use the currency's minor unit (JPY 0 decimals, BHD 3 decimals).
- Structured key=value logging in `custom-kount360-*.log` with cartridge version and site
  on every line; optional masked request/response body logging.
