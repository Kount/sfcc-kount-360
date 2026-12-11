---
title: int_kount360 feature analysis and gaps
type: analysis
status: draft
created: 2026-12-10
related: [README.md, AGENTS.md]
---

# int_kount360: features, gaps and options

This compares the standalone `int_kount360` cartridge (v1.0.0) with the legacy SFCC
cartridges in `sfcc_link` (`int_kount` Command core, `int_kount_sfra`, `int_kount_controllers`,
`kount_sg_changes`, `int_kount_360_sfra`), the Magento 2 Kount 360 plugin, and the hosted
Shopify, WooCommerce and BigCommerce integrations. It checks each gap against the Payments
Fraud v2.0 Integration Guide and against what SFCC can do.

Legend:

- **Size**: S = under 2 days, M = up to a week, L = more than a week or needs a design.
- **Merchant**: needs data or code from the merchant's payment cartridge, OMS or site.
- Paths: `int_kount360/...` means `cartridges/int_kount360/cartridge/...` in this repo.
  `sfcc_link/...` means `/Users/bad4/dev/tpa/sfcc_link/cartridges/...`. `magento/...` means
  `/Users/bad4/dev/magento2-kount-360/...`.
- "Guide" means the Payments Fraud v2.0 Integration Guide.

Statements about SFRA base behaviour (`app_storefront_base`, not in this repo) come from SFRA
6-8 `CheckoutServices-PlaceOrder` and `checkoutHelpers.placeOrder`. Check them against the
merchant's SFRA version.

## 1. Features that exist

| Feature | How it works in int_kount360 | Compared to legacy / other integrations |
|---|---|---|
| Post-auth risk inquiry | `app.post.auth` hook builds the Orders API body and POSTs `?riskInquiry=true` after `COHelpers.handlePayments` (`int_kount360/scripts/hooks/kount360CheckoutHooks.js`, `scripts/kount360/orderRequest.js`). | Legacy needed controller edits (`Kount.postRiskCall` wrapping `handlePayments`, see legacy guide step 6). This uses SFRA hooks only, no base overrides. |
| Decision to SFRA status | `app.fraud.detection` returns `success` / `flag` / `fail` for APPROVE / REVIEW / DECLINE (`scripts/kount360/decision.js`). SFRA then confirms, sets Not Confirmed, or fails the order. | Same outcome as legacy `kount_Status`. Magento and BC have configurable status mapping; this does not. |
| Fail-open / fail-closed | `kount360FailOpen` pref; on error the order gets `kount360Status=ERROR` and SFRA status `success` or `flag` (`decision.errorStatus`). | Legacy used a RETRY status plus a retry job. No retry here (see section 2). |
| Refused payment reporting | If `handlePaymentResult.error`, POSTs with `riskInquiry=false`, `transactionStatus=REFUSED` (`kount360CheckoutHooks.js`). | Matches legacy. Result is only logged, not stored on the failed order. |
| Device data collection | `app.template.afterFooter` renders the collector only on `Checkout-Begin` (`scripts/hooks/kount360TemplateHooks.js`, `templates/default/kount360/deviceDataCollector.isml`). Session ID in `session.privacy`, alphanumeric, reset after each order (`scripts/kount360/deviceSession.js`). | Legacy injected `K-DataCollector` into `paymentOptions.isml`. Legacy also excluded internal IPs (`kount_IPFilter`); this does not. |
| OAuth token cache | Token cached in custom cache `kount360PaymentsFraud`, keyed by site, environment and API key hash; one retry on 401 (`scripts/kount360/client.js`, `caches.json`). | Same idea as Magento `ApiClient` retry. |
| Environment switch | `kount360Environment` picks auth, Orders and DDC URLs in code (`scripts/kount360/config.js`). | Legacy 360 overlay made merchants edit service credential URLs (migration doc). |
| Service framework | `kount360.pf.auth` (2 s) and `kount360.pf.orders` (5 s) with circuit breaker 10 calls / 60 s, secrets masked in comm logs (`metadata/site_template/services.xml`, `scripts/kount360/services.js`). | Legacy had a configurable `kount_ServiceTimeOut` pref. |
| Order data mapped | merchantOrderId, channel, deviceSessionId, userIp, account (guest/registered), items (sku, name, price, category, brand, UPC), fulfillment per shipment (SHIPPED or STORE_PICK_UP via `shipment.custom.fromStoreId`), transactions (processor, payment type, BIN, last4, card brand, totals, tax, billed person, auth result). Empty fields removed (`orderRequest.compact`). | Shopify/BC also send promotions, AVS/CVV and custom fields. Magento sends custom fields (coupon, carrier). |
| Result stored on order | `kount360Status`, `kount360Decision`, `kount360Omniscore`, `kount360ReasonCode`, `kount360PolicyNames`, `kount360OrderId`, `kount360DeviceId`, `kount360DeviceSessionId`, plus an order note (`decision.persist`). Shown in BM order Attributes under group `Kount360` (`metadata/site_template/meta/system-objecttype-extensions.xml`). | Legacy stored more Command fields (GEOX, VELO, etc.). Magento has a dedicated order tab. |
| Webhook endpoint | `Kount360-Webhook` checks timestamp grace and RSA-PSS SHA-256 signature, then queues the raw body in custom object `Kount360WebhookQueue` keyed by event ID (`controllers/Kount360.js`, `scripts/kount360/webhooks.js`). | Same route name as `int_kount_360_sfra`. Legacy Command ENS used an IP allow-list instead. |
| Webhook processing job | `Kount360PF-ProcessWebhookQueue-<site>` every 5 minutes; retries failing records up to `MaxAttempts`, then parks them (`scripts/jobs/processWebhookQueue.js`, `metadata/site_template/jobs.xml`). | Legacy and 360 overlay used the same queue-plus-job pattern. |
| Order.StatusChange handling | APPROVE confirms and sets export READY; REVIEW / HOLD sets Not Confirmed; DECLINE fails CREATED orders or cancels NEW/OPEN ones. Idempotent by event ID (last 20) and event date (`scripts/kount360/events.js`). | Shopify/Magento also capture, void or refund on decision. Magento also handles `Order.NotesAdd`. |
| Logging | key=value lines with version and site per area, secrets masked; optional masked payload logging with a production warning (`scripts/kount360/logger.js`, `client.maskPayload`, `config.problems`). | Better than legacy. Woo and Magento add log download in admin; SFCC has Log Center. |

## 2. Exists but could be improved

Each item was checked in code. Items 1, 2, 4 and 5 were fixed on 2026-12-10 in PR #1 (marked **Fixed**) and are covered by unit and e2e tests.

1. **Fixed: REVIEW and ERROR orders were export READY.** Now `scripts/checkout/checkoutHelpers.js` extends SFRA's `placeOrder` and sets NOTEXPORTED for flagged orders (preference `kount360HoldExportOnReview`, default on); a webhook APPROVE releases them and a REVIEW/HOLD holds them again. Original finding: SFRA `placeOrder` sets
   `EXPORT_STATUS_READY` for every placed order, including `flag`. The cartridge only relies on
   confirmation status. An OMS or export job that selects on export status alone will ship
   REVIEW orders. Legacy set `EXPORT_STATUS_NOTEXPORTED` for review
   (`sfcc_link/int_kount/cartridge/scripts/kount/kountEventHub.js:57`,
   `sfcc_link/int_kount_360_sfra/cartridge/scripts/kount/kount360EventHub.js:28`). Fix: after
   `placeOrder`, set NOTEXPORTED for REVIEW/ERROR (needs a hook that runs after placement, see
   item 3 of section 4, or `app.post.auth` plus re-check). Size S-M.
2. **Fixed: webhook APPROVE could reset an exported order to READY.** Now READY is only set from NOTEXPORTED. Original finding: `applyStatusChange` sets
   `EXPORT_STATUS_READY` whenever order status is NEW or OPEN, without checking the current
   export status (`events.js`). Because of item 1 a REVIEW order may already be EXPORTED;
   approving it later sets it back to READY and can cause a second export. Only set READY
   when the export status is NOTEXPORTED. Size S.
3. **No retry when Kount 360 is unreachable.** An order with `kount360Status=ERROR` is never
   sent to Kount again. With fail-closed it sits Not Confirmed and is not in the Kount 360
   case queue, so no analyst can approve it and no webhook will arrive. With fail-open it is
   never screened. Legacy had `kountRetry.js` (`sfcc_link/int_kount/cartridge/scripts/jobs/kountRetry.js`),
   Woo has `kfpwoo_retry_api_call` (`woo-commerce/plugin/services/kfpwoo-api-call.php:141`).
   See section 4.
4. **Fixed: shopper decline message was not defined.** `templates/resources/error.properties` now has `message.error.kount360`; the e2e suite checks the page. Original finding: `fraudDetection` returns `errorCode: 'kount360'`
   and SFRA redirects to `Error-ErrorCode?err=kount360` (confirmed by the e2e test,
   `AGENTS.md` "What the tests cover"). SFRA reads `message.error.kount360` from
   `error.properties`; the cartridge ships no `templates/resources`, so the page shows the raw
   key or a generic message depending on SFRA version. The `errorMessage` string in the hook is
   not shown. Legacy had `kount.DECLINED` in `kount.properties`. Add
   `templates/resources/error.properties` with that key. Size S.
5. **Fixed: money was always value x 100.** `minorUnits` now uses the currency's fraction digits. Original finding: `minorUnits` and item price use `* 100`
   (`orderRequest.js`). The guide asks for the lowest denomination; JPY, KRW (0 decimals) and
   BHD, KWD (3 decimals) are wrong by 100x or 10x. Use `dw.util.Currency.getCurrency(code)`
   fraction digits. Size S.
6. **Split tender repeats order totals.** `buildTransactions` writes `orderTotal`, `subtotal`,
   tax and the full item list on every payment instrument. A gift certificate plus a card
   sends the order total twice. Use `paymentTransaction.amount` per instrument. Size S.
7. **Item price ignores promotions.** `buildItems` uses `pli.getPrice()` (base price), not
   `getAdjustedPrice()`, and no `promotions[]` are sent. See section 4 for promotions. Size S.
8. **Payment type map is small.** Only `CREDIT_CARD`, `PayPal`, `GIFT_CERTIFICATE`,
   `DW_APPLE_PAY`, `DW_GOOGLE_PAY` are mapped; anything else is `NONE` (`orderRequest.js`
   `PAYMENT_TYPES`). Adyen, Cybersource, Klarna, Afterpay and Salesforce Payments use their
   own method IDs. The guide's enum has 30+ values (KLARNA, AFTRPAY, AFFIRM, AMZN, SAMPAY,
   DEBIT_CARD, TOKEN...). Add a site preference (JSON) that maps method IDs to the enum.
   Size S.
9. **Card brand map.** Visa, Mastercard, Amex and Discover are mapped. The candidate note
   "more card brands" is mostly moot: the guide's `cardBrand` enum is only
   `americanexpress, discover, legacy, mastercard, visa`. JCB, Diners and Maestro have no
   valid value; leaving them empty is correct. BIN is cut to 6 digits; the guide allows up to 8.
   Size S for the BIN change.
10. **Shipping method guessed from names.** `shippingMethodType` regex-matches ID and display
    name for same day / overnight / 2-day / express, default STANDARD. A misnamed method gives
    a wrong value. Add an optional custom attribute on `ShippingMethod` (enum) that wins over
    the guess. Size S.
11. **`paymentToken` omitted.** Deliberately left out until the 64-character KHASH algorithm for
    Kount 360 is confirmed (`orderRequest.js` comment). Legacy hashed the PAN and saved wallet
    cards (`sfcc_link/int_kount/cartridge/scripts/kount/kHash.js`, legacy guide step 6). Without
    it, card velocity and linking in Kount 360 rely on BIN/last4 only. See section 4.
12. **Fixed 2026-12-11: only `Order.StatusChange` was handled.** `Order.Update` is now handled with the same rules as tpa-common. Original finding: Everything else is logged as ignored
    (`events.js` `handlers`). The hosted TPA integrations subscribe to `Order.Update` and read
    `order.riskInquiry.decision` (`tpa-common/pkg/ens/processor.go:23`,
    `tpa-common/pkg/k360/onboard/operations.go:104`); Magento also handles `Order.NotesAdd`
    (`magento/etc/di.xml`). If a merchant registers `Order.Update` in the portal, decisions are
    dropped silently. The guide text does not document webhook payloads, so confirm the
    `Order.Update` shape with Kount before building. Size S-M.
13. **Webhook DECLINE only cancels in SFCC.** `OrderMgr.cancelOrder` does not void or refund
    the payment, and does nothing if the order is already exported or completed
    (`decline-not-applied-status-*` is only logged). The merchant has to act. A note is added,
    but nothing alerts anyone. See "decision extension hook" in section 4.
14. **Device data only on `Checkout-Begin`.** Fine for standard SFRA one-page checkout. Custom
    checkouts, express buttons on cart/PDP (Apple Pay, PayPal express) and Salesforce Payments
    express checkout skip `Checkout-Begin`, so no device session is sent. Make the action list a
    site preference. Size S.
15. **No tracking-consent check before DDC.** The collector loads whenever the integration is
    on. SFRA has a tracking consent banner (`session.trackingAllowed`). Whether fraud device
    collection needs consent is a legal question per merchant; a preference to honour consent
    would cover it. Merchants with their own Content Security Policy must allow
    `ssl.kaptcha.com` / `tst.kaptcha.com`; README does not say this. Size S.
16. **Refused-payment result not stored.** The Kount order ID of a refused-payment report is
    only logged. Store it on the failed order for support. Size S.
17. **`authorizationStatus.dateTime` is order creation time,** not the authorization time, and
    `processor` is the SFCC processor ID (for example `BASIC_CREDIT`), not the gateway name the
    guide expects ("ADYEN"). Low impact. Size S.
18. **Token cache is per app server.** SFCC custom caches are not shared across application
    servers, so each server fetches its own token. That is correct and cheap (one auth call per
    server per hour); no change needed, just document it.
19. **Webhook latency.** Decisions apply up to 5 minutes after the webhook (job interval).
    Acceptable; the interval can be lowered in BM. Document it in README.
20. **SFRA only.** No SCAPI/OCAPI hooks and no PWA Kit (Composable Storefront) DDC. Headless
    stores get no screening at all, silently. Legacy supported SiteGenesis via
    `int_kount_controllers`; that is not worth reviving. See section 4 for headless.

## 3. Candidate list: what was wrong

- **"Order updates via PATCH (Magento, legacy SFCC)"**: no integration studied sends refund,
  cancel, capture, fulfillment or chargeback updates. Magento's PATCH
  (`magento/Model/RisService.php:132-158`) and Woo's MODE U PATCH
  (`woo-commerce-orchestrator/internal/domain/assessment/k360/k360.go:67`) only send the
  authorization result in pre-auth mode. Legacy used Command RIS mode `U` for the same purpose.
  The guide does describe PATCH and a separate "Chargebacks and Refunds" endpoint, so it is
  possible, but it would be new for Kount integrations.
- **"AVS/CVV via basket.custom.kount_AVST"**: the legacy docs say basket, the legacy code reads
  `order.custom.kount_AVST/AVSZ/CVVR` (`sfcc_link/int_kount/cartridge/scripts/kount/postRiskInqueryService.js:167`)
  and defaults to `X`. The merchant had to fill them; only test values were ever set by the
  cartridge (`kount_sg_changes/.../COPlaceOrder.js:146`).
- **"Hold confirmation and gift certificate emails"**: the confirmation email part is right
  (legacy guide step 6). The gift certificate part only applies to SiteGenesis; SFRA base does
  not sell gift certificates.
- **"More card brands"**: limited by the API enum (section 2, item 9).
- **"Log retention setting (Woo)"**: Woo has log download/delete (`kfpwoo_download_log`,
  `kfpwoo_delete_logs`), not a retention setting. In SFCC log retention is the platform's.
- **"Auto capture/void/refund on decision (Shopify, Magento)"**: correct for Shopify
  (`shopify-status-worker/README.md`) and Magento (`magento/Model/Config/Source/DeclineAction.php`:
  hold, void, refund). BigCommerce and Woo only change status and add notes.

## 4. Does not exist but possible in SFCC

### 4.1 Retry job for unscreened orders
- **Who has it**: legacy SFCC (`kountRetry.js`, `kount_OrderMaxRetries`), Woo (Action Scheduler retry), Magento (queue `kount.orderupdate`, `magento/etc/queue_consumer.xml`).
- **SFCC build**: job step querying `OrderMgr.searchOrders('custom.kount360Status = {0} AND custom.kount360Retries < {1}', ...)`, resend with `riskInquiry=true`, then apply the decision with the same code as `events.applyStatusChange`. New attribute `kount360Retries`.
- **Caveats**: card number is masked after the placing request, so BIN is lost on retry (`buildPayment` already handles it). Device session ID is on the order, so device data still links. Decide what DECLINE means for an already placed fail-open order (cancel vs note only).
- **Size**: M.

### 4.2 Promotions and coupons
- **Who has it**: Shopify (`shopify-order-enrichment-worker/internal/domain/enrich/factoryK360.go:468` `setPromotions`), BigCommerce (coupons), Magento and Woo as custom fields (`COUPON_CODE`, `WOO_COUPON_CODES`).
- **SFCC build**: map `order.getPriceAdjustments()`, shipping and product-level adjustments and `getCouponLineItems()` to `promotions[]` (id, description, discount amount, currency). Pure mapping in `orderRequest.js`.
- **Size**: S.

### 4.3 Merchant custom fields (UDF / customFields)
- **Who has it**: legacy SFCC (`kount_UDF` pref, `libKount.getUDFValue`), Magento, Shopify, Woo, BC (all send `customFields`).
- **SFCC build**: site preference with a JSON map `{ "KOUNT_FIELD": "order.custom.x" | "customer.profile.custom.y" | "shipment.shippingMethodID" }`, resolved with a small path reader; validate per guide (key max 32 chars, string max 256, no objects). Add a custom hook `app.kount360.customFields` so merchants can add values in code.
- **Caveats**: fields must first exist in the Kount 360 portal.
- **Size**: S-M.

### 4.4 AVS, CVV and 3-D Secure results
- **Who has it**: Shopify (UDF `SHOPIFY_AVS_CODE`, `SHOPIFY_CVV_CODE`, 3DS custom field), BigCommerce (`avs_result`, `cvv_result` in `bc-order-enrichment-worker/internal/domain/bigcommerce/client.go:126`), Woo (`kfpwoo_get_avs_code`, Braintree meta), legacy SFCC (order custom attributes filled by the merchant).
- **SFCC build**: the guide fields are `transactions.authorizationStatus.verificationResponse.avsStatus / cvvStatus` and `eciResponseCode`. SFCC has no standard place for them; each processor cartridge (Adyen, Cybersource, Braintree) stores them in its own `paymentTransaction.custom` attributes. Provide site preferences naming the attribute to read, plus a custom hook so a processor cartridge can return them.
- **Merchant**: yes, values come from the payment processor.
- **Size**: M.

### 4.5 Pre-auth mode
- **Who has it**: legacy SFCC (`RISK_WORKFLOW_TYPE_PRE`, pre-risk call in `CheckoutServices-SubmitPayment`), Woo (`kfpwoo-pre-auth.php`), Magento (`Model/Workflow/PreAuth.php`).
- **SFCC build**: no SFRA hook runs between order creation and `handlePayments`. Options: `server.prepend` on `CheckoutServices-PlaceOrder` (no order number yet; would have to reserve one) or hooking the merchant's `app.payment.processor.<id>` `Authorize` (processor-specific). Then PATCH the auth result and AVS/CVV in `app.post.auth` (guide "Pre-authorization versus post-authorization").
- **Caveats**: a DECLINE must stop authorization, which the cartridge cannot do without touching the payment flow. Every inquiry costs money, including declined ones. Two API calls per checkout.
- **Size**: L. Low demand on SFCC; the guide recommends post-auth when AVS/CVV are wanted.

### 4.6 Payment token (KHASH) including saved cards
- **Who has it**: legacy SFCC (`kHash.js`, hash stored on wallet cards in `PaymentInstruments` controller).
- **SFCC build**: hash the PAN in `app.post.auth` while the raw number is readable; for saved cards hash at save time (`CustomerPaymentInstrument.custom`) since the raw PAN is not available later. Processor tokens go as `type=TOKEN` plus KHASH of the token (guide `paymentToken`).
- **Caveats**: blocked on Kount confirming the 64-char Kount 360 KHASH algorithm and salt delivery (`^[A-Z0-9]{64}$`). Many SFRA payment cartridges (Adyen, Cybersource with Flex) never expose the PAN to SFCC; then only the token path applies. PCI review needed.
- **Size**: M once the algorithm is confirmed.

### 4.7 Decision extension hook (auto capture / void / refund)
- **Who has it**: Shopify (status worker captures or voids), Magento (decline action: hold, void, refund).
- **SFCC build**: do not move money in the cartridge. Call a custom hook `app.kount360.decision` (via `dw.system.HookMgr`) from the webhook job and checkout with `(order, decision, source)`. Merchants implement capture/void in their payment cartridge or OMS. Document an example.
- **Merchant**: yes.
- **Size**: S.

### 4.8 Hold confirmation email for REVIEW orders
- **Who has it**: legacy SFCC (send only when APPROVED, legacy guide step 6).
- **SFCC build**: SFRA calls `COHelpers.sendConfirmationEmail` after placing any non-failed order. Override `*/cartridge/scripts/checkout/checkoutHelpers.js` in `int_kount360` (extend base module, wrap `sendConfirmationEmail` to skip when `kount360Status` is REVIEW or ERROR with fail-closed), and send it from the job on webhook APPROVE using `order.customerLocaleID`.
- **Caveats**: a module override is more invasive than hooks and can clash with other cartridges that override the same helper. Make it a preference, default off.
- **Size**: M.

### 4.9 Kount notes back to the order
- **Who has it**: Shopify, BC, Woo (`kfpwoo_ens_update_order_note`), Magento (`Order.NotesAdd`).
- **SFCC build**: add an `Order.NotesAdd` handler in `events.js` that calls `order.addNote('Kount 360', ...)`. Same queue and job.
- **Caveats**: confirm Kount 360 sends that event to merchant webhooks (only Magento handles it; not in the guide).
- **Size**: S.

### 4.10 Order.Update webhook handler
- See section 2, item 12. Map `order.riskInquiry.decision` changes to the existing status logic.
- **Size**: S once the payload is confirmed.

### 4.11 Configurable decline / status actions
- **Who has it**: Magento (`decline_action`, `prevent_resetting_order_status`), BigCommerce (merchant status mapping).
- **SFCC build**: site preferences: on webhook DECLINE either cancel (today) or leave open with Not Confirmed and NOTEXPORTED for manual handling; on webhook REVIEW of a confirmed order, whether to un-confirm. A guard to skip changes once the order is exported or shipped (`shippingStatus`).
- **Size**: S.

### 4.12 Exclude payment methods
- **Who has it**: Magento (`disable_methods`).
- **SFCC build**: set-of-string site preference of payment method IDs; `postAuthorization` returns early if every instrument is excluded (e.g. invoice, B2B terms, cash on delivery).
- **Size**: S.

### 4.13 Agent (order on behalf) and internal IP detection
- **Who has it**: legacy SFCC (`kount_IPFilter` excluded internal IPs from device data), Shopify (`ExcludeDevice` for recurring and server-generated orders, internal IP check in `shopify-order-enrichment-worker/internal/domain/enrich/servergenerated.go`).
- **SFCC build**: skip DDC and send no `deviceSessionId` when `session.isUserAuthenticated()` (Business Manager agent / Order on Behalf) or when `request.httpRemoteAddress` is in a configured CIDR list. Optionally set a custom field `ORDER_SOURCE=AGENT`.
- **Caveats**: SFCC has no native subscriptions; recurring detection only applies if the merchant has a subscription cartridge, so expose it through the custom fields hook (4.3) instead.
- **Size**: S.

### 4.14 Digital fulfillment
- **Who has it**: Shopify (`IsDigital` from `RequiresShipping`), Woo (`WOO_IS_DIGITAL`), BC (`order_is_digital`).
- **SFCC build**: send `fulfillment.type=DIGITAL` and `items.isDigital=true` for gift certificate line items and for shipments flagged by a merchant attribute (SFCC has no native "digital product" flag; a product custom boolean is the usual pattern).
- **Size**: S.

### 4.15 Order lifecycle updates (refund, cancel, chargeback)
- **Who has it**: none of the studied integrations. The guide offers Orders PATCH and an "Update Orders' Chargebacks and Refunds" endpoint for model training.
- **SFCC build**: job that finds orders changed since the last run (cancelled, `paymentStatus` changes) and PATCHes `transactionStatus` (CANCELLED, REFUNDED, ...). Plus an exported helper `kount360.reportUpdate(order, data)` that OMS integrations can call.
- **Caveats**: in most SFCC setups capture, refund and chargebacks happen in the OMS or PSP, not in SFCC, so SFCC rarely knows. Real value only with OMS cooperation (Salesforce OMS, or PSP webhooks).
- **Merchant**: yes.
- **Size**: M-L.

### 4.16 Headless: SCAPI / OCAPI and PWA Kit
- **Who has it**: none of the Kount SFCC cartridges.
- **SFCC build**: `dw.ocapi.shop.order.afterPOST` (order created via SCAPI/OCAPI) or `dw.ocapi.shop.order.payment_instrument.afterPATCH`/authorize hooks to run the inquiry; decision applied by failing/confirming the order in the hook. DDC needs a PWA Kit React component that loads the collector and passes the session ID to the basket (custom attribute via SCAPI). Webhook endpoint still works (it is an SFRA controller; for pure headless it needs a separate controller cartridge or a custom SCAPI endpoint).
- **Caveats**: payment authorization in PWA Kit stores is processor-specific; timing of authorization vs order creation differs from SFRA. Needs a sandbox with PWA Kit.
- **Size**: L.

### 4.17 Business Manager helpers
- **Who has it**: Magento (order view tab, admin log download), Woo (admin order meta box, log download).
- **SFCC build**: the order Attributes tab already shows the `Kount360` group. A small `bm_kount360` cartridge with `bm_extensions.xml` could add a menu action that lists ERROR / REVIEW orders, shows parked webhook queue records with a "retry" button, and links to the Kount 360 portal order (`kount360OrderId`).
- **Size**: M. Lower priority than 4.1.

## 5. Not recommended / out of scope

- **Email alerts on errors and risk changes** (legacy `kount_NotificationEmail`, ENS email lists). SFCC already has job failure notifications and Log Center alerting; Kount 360 has its own portal notifications. Emailing from storefront code needs templates, recipients and spam handling for little gain. If needed, make the job return ERROR/PARTIAL (it already returns PARTIAL) and use BM job notifications.
- **Webhook IP allow-list** (legacy `kount_IP_RANGE`, Magento `addition_ips`). The RSA-PSS signature plus timestamp check is stronger, and Kount 360 egress IPs are not a published contract; an allow-list would add outages on IP changes.
- **Log retention / log download settings** (Woo, Magento). SFCC manages log files and retention; WebDAV and Log Center already give access.
- **SiteGenesis support** (legacy `int_kount_controllers`, `kount_sg_changes`). SiteGenesis is end of life.
- **Gift certificate hold** (legacy). SFRA base does not sell gift certificates.
- **Moving money in the cartridge** (auto capture/void/refund). Payment operations belong to the payment cartridge or OMS; provide the hook (4.7) instead.
- **Pre-auth by default** (4.5). Possible but invasive, more expensive, and not requested by SFCC merchants so far. Keep it as an option only if a merchant asks.
- **Extra card brands.** Not in the API enum.

## 6. Priority list

1. **Retry job for ERROR orders** (4.1): fail-closed orders are otherwise stuck with no way to reach the Kount case queue.
2. **Split-tender totals** (section 2, item 6): multi-tender orders repeat the order total per transaction.
3. **KHASH payment token** (4.6), once Kount confirms the algorithm: biggest model-quality gap.
4. **Order.Update webhook handling** (section 2 item 12, 4.10): confirm with Kount which event merchant webhooks should use.

Already fixed on 2026-12-10: export hold for REVIEW/ERROR orders, no re-export on APPROVE, currency minor units, decline message.
5. **Configurable payment method map, exclusions and DDC actions** (section 2 items 8 and 14, 4.12): unmapped methods go as `NONE` and express checkouts lose device data.
6. **Promotions and custom fields** (4.2, 4.3): every other Kount integration sends them; low effort.
7. **Order.Update / NotesAdd webhook handling and decision hook** (4.9, 4.10, 4.7): keeps working if merchants register the event type the hosted integrations use, and lets merchants automate capture/void.
8. **AVS/CVV/3DS via processor attributes** (4.4): highest model value of the remaining data gaps, but needs per-processor setup.

KHASH (4.6) would rank in the top 3 for model quality once Kount confirms the algorithm; headless
support (4.16) should be scoped separately when a PWA Kit merchant asks.
