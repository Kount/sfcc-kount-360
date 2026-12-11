# Kount 360 for Salesforce B2C Commerce (SFRA)

`int_kount360` is a cartridge that adds Kount 360 Payments Fraud to a Salesforce B2C Commerce storefront built on SFRA. It installs on its own: the legacy Kount Command cartridges (`int_kount`, `int_kount_sfra`, `int_kount_360_sfra` from [Kount/sfcc_link](https://github.com/Kount/sfcc_link)) are not needed and should not be on the same cartridge path.

## What it does

- Collects device data on the checkout page with the Kount 360 device data collector.
- After payment authorization, sends the order to the Kount 360 Orders API (v2) with a risk inquiry.
- Acts on the decision:

  | Kount 360 decision | Order in SFCC |
  |---|---|
  | APPROVE | Placed, confirmed, ready for export |
  | REVIEW | Placed, confirmation status Not Confirmed, export status Not Exported until approved |
  | DECLINE | Failed; the shopper sees the checkout error page |
  | Kount 360 unreachable | Placed, Not Confirmed and Not Exported (default), or placed normally when "Place Orders When Kount 360 Is Unavailable" is on |

- Reports refused payments to Kount 360 without a risk inquiry.
- Receives Kount 360 webhooks (`Order.Update`, recommended, same as Kount's Shopify, BigCommerce and WooCommerce apps; `Order.StatusChange` also accepted) when an analyst approves or declines an order in the Kount 360 portal. A job applies them: approve confirms the order, decline cancels it, hold puts it back in review. Webhooks are signature-checked, de-duplicated and applied in order.
- Stores the Kount 360 order ID, decision, Omniscore, reason code, policies and device ID on the order and adds an order note.

## Requirements

- SFRA 6 or later (tested on SFRA 7.0.0 and 8.0.0).
- A Kount 360 account with Payments Fraud: client ID, API key, and the webhook public key from the Kount 360 portal.

## Install

Download `sfcc-kount-360-<version>.zip` from [Releases](https://github.com/Kount/sfcc-kount-360/releases).

1. **Upload the cartridge.** Upload `cartridges/int_kount360` to your code version (UX Studio, the VS Code Prophet extension, `sfcc-ci code:deploy`, or WebDAV).
2. **Cartridge path.** In Business Manager, Administration > Sites > Manage Sites > your site > Settings, put `int_kount360` first: `int_kount360:app_storefront_base` (plus your own cartridges and plugins in the usual order, with `int_kount360` to the left of `app_storefront_base`).
3. **Import metadata.** In `metadata/site_template`, rename the folder `sites/SITEID` to your site ID, and in `jobs.xml` replace `SITEID` with your site ID (copy the `<job>` block once per site). Zip the `site_template` folder and import it in Administration > Site Development > Site Import & Export.
4. **Configure.** Merchant Tools > Site Preferences > Custom Preferences > "Payments Fraud in Kount 360 Configurations":

   | Preference | Value |
   |---|---|
   | Enable Payments Fraud | On |
   | Environment | Sandbox while testing, Production when live |
   | Client ID | Your Kount 360 client ID |
   | API Key | From the Kount 360 portal, Admin > API Keys |
   | Channel | Optional; defaults to the site ID |
   | Place Orders When Kount 360 Is Unavailable | Off (recommended): orders are held for review if Kount 360 cannot be reached |
   | Enable Webhooks | On |
   | Webhook Public Key | From the Kount 360 portal webhook settings |
   | Webhook Grace Period (seconds) | 300 |
   | Hold Export of Orders in Review | On (recommended): orders under review are not exported to your OMS until approved |
   | Log Request and Response Bodies | Off (troubleshooting only) |

5. **Webhook.** In the Kount 360 portal, create a webhook for event type **Order.Update** with the URL
   `https://<your storefront host>/on/demandware.store/Sites-<siteId>-Site/<locale>/Kount360-Webhook`
6. **Webhook job.** The import creates job `Kount360PF-ProcessWebhookQueue-<siteId>`, running every 5 minutes. Check it is enabled in Administration > Operations > Jobs.
7. **Logging.** In Administration > Operations > Custom Log Settings, set log category `kount360` to INFO.

Notes:
- The cartridge extends SFRA's `checkoutHelpers.placeOrder` (through `module.superModule`) to hold export. If another cartridge also overrides `checkoutHelpers.js`, keep `int_kount360` to the left of it or merge the change.
- The shopper message for a declined order is `message.error.kount360` in `templates/resources/error.properties`; override it in your own cartridge.
- If your storefront sends a Content Security Policy, allow `https://ssl.kaptcha.com` (production) and `https://tst.kaptcha.com` (sandbox) for scripts and connections.
- Webhook decisions are applied by the job, so they show on the order up to 5 minutes after the analyst acts.

## Logs and troubleshooting

All log lines are in `custom-kount360-*.log` (Administration > Site Development > Development Setup > Log Files, or the Log Center). Each line is one event with key=value fields, the cartridge version and the site, for example:

```
event=checkout.result v=1.0.0 site=RefArch orderNo=00001234 sfraStatus=success status=APPROVED decision=APPROVE omniscore=62.3 kountOrderId=JVT3YZ6P7JN1Q64J ms=412
```

| Symptom | Look for |
|---|---|
| Orders not screened | `checkout.skipped` (integration off or API key empty), `token.failed` (wrong API key or environment) |
| Orders stuck Not Confirmed | `checkout.kount-unavailable`, `orders.failed` (status, HTTP code, hint) |
| No device data in Kount 360 | `ddc.no-client-id`, `checkout.no-device-session`, `checkout.device-not-matched` |
| Portal decisions not reaching SFCC | `webhook.rejected` (reason: bad-signature, expired-timestamp, missing-signature, no-public-key), `webhook.ignored` (webhooks off), `events.unknown-order` (wrong site in the webhook URL) |
| Webhooks received but orders unchanged | `job.done` counts, `job.record-failed`, `job.record-parked`; Custom Objects > Kount360WebhookQueue |

Set `kount360.client` to DEBUG for per-call request summaries. "Log Request and Response Bodies" writes full bodies with names, phone numbers and card data masked; keep it off in production.

## Support

Contact Kount support, or see the Kount developer documentation at https://developer.kount.com.
