'use strict';

/**
 * Site preference access and environment endpoints for Kount 360 Payments Fraud.
 * Endpoints are chosen in code from the kount360Environment preference so the
 * merchant does not have to edit service credential URLs in Business Manager.
 */

var Site = require('dw/system/Site');

var ENDPOINTS = {
    SANDBOX: {
        auth: 'https://login-uat.equifax.com/as/token',
        orders: 'https://api-sandbox.kount.com/commerce/v2/orders',
        ddc: 'https://tst.kaptcha.com'
    },
    PRODUCTION: {
        auth: 'https://login.equifax.com/as/token',
        orders: 'https://api.kount.com/commerce/v2/orders',
        ddc: 'https://ssl.kaptcha.com'
    }
};

/**
 * @param {string} id - site preference ID
 * @returns {*} raw preference value
 */
function pref(id) {
    return Site.getCurrent().getCustomPreferenceValue(id);
}

/**
 * Enum preferences come back as EnumValue objects; plain values pass through.
 * @param {*} value - preference value
 * @returns {*} primitive value
 */
function enumValue(value) {
    return value && typeof value === 'object' && 'value' in value ? value.value : value;
}

/**
 * @returns {string} SANDBOX or PRODUCTION
 */
function getEnvironment() {
    return enumValue(pref('kount360Environment')) === 'PRODUCTION' ? 'PRODUCTION' : 'SANDBOX';
}

/**
 * @returns {{auth: string, orders: string, ddc: string}} endpoints for the configured environment
 */
function getEndpoints() {
    return ENDPOINTS[getEnvironment()];
}

/**
 * @returns {string} API key (base64 client credentials from the Kount 360 portal)
 */
function getApiKey() {
    return pref('kount360APIKey') || '';
}

/**
 * @returns {boolean} true when the integration is switched on and has an API key
 */
function isEnabled() {
    return !!pref('kount360Enabled') && !!getApiKey();
}

/**
 * @returns {string} Kount 360 client ID used by the device data collector
 */
function getClientId() {
    return String(pref('kount360ClientId') || '').trim();
}

/**
 * Orders API channel. Must not contain > < & ' or ".
 * @returns {string} channel
 */
function getChannel() {
    var channel = String(pref('kount360Channel') || Site.getCurrent().getID()).toUpperCase();
    return channel.replace(/[><&'"]/g, '');
}

/**
 * @returns {boolean} true to place orders unflagged when Kount 360 cannot be reached
 */
function isFailOpen() {
    return !!pref('kount360FailOpen');
}

/**
 * @returns {boolean} true when inbound webhooks are accepted
 */
function isWebhooksEnabled() {
    return !!pref('kount360WebhooksEnabled');
}

/**
 * @returns {string} base64 public key used to verify webhook signatures
 */
function getWebhookPublicKey() {
    return pref('kount360WebhookPublicKey') || '';
}

/**
 * @returns {number} seconds a webhook timestamp may differ from server time
 */
function getWebhookGracePeriod() {
    var value = Number(pref('kount360WebhookGracePeriod'));
    return value > 0 ? value : 300;
}

/**
 * Keep orders placed for review (REVIEW, or Kount unavailable with fail-closed)
 * out of order export until they are approved. Default on.
 * @returns {boolean} true to hold export
 */
function isHoldExportOnReview() {
    var value = pref('kount360HoldExportOnReview');
    return value === null || value === undefined ? true : !!value;
}

/**
 * Log masked Orders API request and response bodies at INFO.
 * For troubleshooting on sandboxes only; keep off in production.
 * @returns {boolean} true when payload logging is on
 */
function isLogPayloads() {
    return !!pref('kount360LogPayloads');
}

/**
 * Configuration summary without secrets, for logs and support.
 * @returns {Object} summary
 */
function summary() {
    return {
        enabled: !!pref('kount360Enabled'),
        apiKeySet: !!getApiKey(),
        environment: getEnvironment(),
        clientId: getClientId() || null,
        channel: getChannel(),
        failOpen: isFailOpen(),
        webhooksEnabled: isWebhooksEnabled(),
        webhookPublicKeySet: !!getWebhookPublicKey(),
        webhookGraceSeconds: getWebhookGracePeriod(),
        logPayloads: isLogPayloads(),
        holdExportOnReview: isHoldExportOnReview()
    };
}

/**
 * Settings that will stop the integration from working as configured.
 * @returns {Array<string>} problems, empty when the configuration is usable
 */
function problems() {
    var list = [];
    if (pref('kount360Enabled') && !getApiKey()) { list.push('kount360Enabled is on but kount360APIKey is empty; orders are not screened'); }
    if (isEnabled() && !getClientId()) { list.push('kount360ClientId is empty; device data is not collected'); }
    if (isWebhooksEnabled() && !getWebhookPublicKey()) { list.push('kount360WebhooksEnabled is on but kount360WebhookPublicKey is empty; every webhook is rejected'); }
    if (isLogPayloads() && getEnvironment() === 'PRODUCTION') { list.push('kount360LogPayloads is on in PRODUCTION; order data (PII) is written to logs'); }
    return list;
}

module.exports = {
    ENDPOINTS: ENDPOINTS,
    getEnvironment: getEnvironment,
    getEndpoints: getEndpoints,
    getApiKey: getApiKey,
    isEnabled: isEnabled,
    getClientId: getClientId,
    getChannel: getChannel,
    isFailOpen: isFailOpen,
    isWebhooksEnabled: isWebhooksEnabled,
    getWebhookPublicKey: getWebhookPublicKey,
    getWebhookGracePeriod: getWebhookGracePeriod,
    isLogPayloads: isLogPayloads,
    isHoldExportOnReview: isHoldExportOnReview,
    summary: summary,
    problems: problems
};
