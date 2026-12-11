'use strict';

/**
 * Kount 360 Orders API client: OAuth token cache plus the orders call.
 * Every failure is returned as {ok: false, error} and never thrown, so the
 * checkout hooks can apply the fail-open / fail-closed policy.
 */

var log = require('*/cartridge/scripts/kount360/logger').get('client');

var CACHE_ID = 'kount360PaymentsFraud';
var EXPIRY_MARGIN_MS = 60000;

/**
 * Separate per site, environment and API key, so a key change in Business
 * Manager takes effect immediately instead of when the cached token expires.
 * @returns {string} cache key
 */
function tokenCacheKey() {
    var Site = require('dw/system/Site');
    var MessageDigest = require('dw/crypto/MessageDigest');
    var Encoding = require('dw/crypto/Encoding');
    var Bytes = require('dw/util/Bytes');
    var config = require('*/cartridge/scripts/kount360/config');
    var digest = new MessageDigest(MessageDigest.DIGEST_SHA_256).digestBytes(new Bytes(config.getApiKey(), 'UTF-8'));
    var keyHash = Encoding.toHex(digest).substring(0, 16);
    return 'token_' + Site.getCurrent().getID() + '_' + config.getEnvironment() + '_' + keyHash;
}

/**
 * @param {boolean} forceRefresh - ignore the cached token
 * @returns {string|null} bearer token
 */
function getToken(forceRefresh) {
    var CacheMgr = require('dw/system/CacheMgr');
    var cache = CacheMgr.getCache(CACHE_ID);
    var key = tokenCacheKey();
    var now = Date.now();

    if (!forceRefresh) {
        var cached = cache.get(key);
        if (cached && cached.token && cached.expiresAt - EXPIRY_MARGIN_MS > now) {
            log.debug('token.cache-hit', { expiresInSec: Math.round((cached.expiresAt - now) / 1000) });
            return cached.token;
        }
    }

    var services = require('*/cartridge/scripts/kount360/services');
    var started = Date.now();
    var result = services.authService.call();
    var ms = Date.now() - started;
    if (!result.ok || !result.object || !result.object.access_token) {
        log.error('token.failed', {
            status: result.status,
            http: result.error,
            message: result.errorMessage,
            ms: ms,
            forceRefresh: !!forceRefresh,
            hint: result.error === 401 || result.error === 400 ? 'check kount360APIKey and kount360Environment' : null
        });
        cache.invalidate(key);
        return null;
    }

    var expiresIn = Number(result.object.expires_in) || 3600;
    cache.put(key, { token: result.object.access_token, expiresAt: now + (expiresIn * 1000) });
    log.info('token.issued', { expiresInSec: expiresIn, ms: ms, forceRefresh: !!forceRefresh });
    return result.object.access_token;
}

/**
 * Short request description for logs, without personal data.
 * @param {Object} body - Orders API request body
 * @returns {Object} fields
 */
function describeRequest(body) {
    var b = body || {};
    var txn = (b.transactions && b.transactions[0]) || {};
    return {
        merchantOrderId: b.merchantOrderId,
        channel: b.channel,
        deviceSessionId: b.deviceSessionId,
        items: b.items ? b.items.length : 0,
        fulfillments: b.fulfillment ? b.fulfillment.length : 0,
        transactions: b.transactions ? b.transactions.length : 0,
        paymentType: txn.payment ? txn.payment.type : null,
        orderTotal: txn.orderTotal,
        currency: txn.currency,
        transactionStatus: txn.transactionStatus,
        account: b.account ? b.account.type : null
    };
}

var MASKED_FIELDS = /^(first|family|middle|preferred|prefix|suffix|phoneNumber|bin|last4|paymentToken|cardBrand|accessToken|access_token)$/;

/**
 * Copy of an Orders API body for logging with names, phone numbers and card
 * data masked. Order number, Kount IDs, email, IP and address stay visible so
 * an order can still be matched (same rule as the Kount Magento 2 plugin).
 * @param {*} value - request or response body
 * @returns {*} masked copy
 */
function maskPayload(value) {
    if (Array.isArray(value)) {
        return value.map(maskPayload);
    }
    if (value && typeof value === 'object') {
        var out = {};
        Object.keys(value).forEach(function (key) {
            out[key] = MASKED_FIELDS.test(key) && value[key] !== null && typeof value[key] !== 'object' ? '****' : maskPayload(value[key]);
        });
        return out;
    }
    return value;
}

/**
 * One Orders API call with a given token.
 * @param {Object} body - request body
 * @param {Object} opts - call options
 * @param {string} token - bearer token
 * @returns {dw.svc.Result} service result
 */
function callOrders(body, opts, token) {
    var services = require('*/cartridge/scripts/kount360/services');
    return services.ordersService.call({
        body: body,
        token: token,
        riskInquiry: !!opts.riskInquiry,
        method: opts.method || 'POST',
        kountOrderId: opts.kountOrderId || null
    });
}

/**
 * Send an order to the Orders API.
 * Written without loops: the SFCC script engine failed to compile an earlier
 * version that had return and break inside a while loop ("Stack underflow").
 * @param {Object} body - Orders API request body
 * @param {Object} options - {riskInquiry, method, kountOrderId}
 * @returns {Object} result: {ok, response, error, httpStatus, ms}
 */
function sendOrder(body, options) {
    var opts = options || {};
    var config = require('*/cartridge/scripts/kount360/config');
    var request = describeRequest(body);
    request.riskInquiry = !!opts.riskInquiry;
    request.method = opts.method || 'POST';
    log.debug('orders.request', request);
    if (config.isLogPayloads()) {
        log.info('orders.request-body', { merchantOrderId: request.merchantOrderId, body: maskPayload(body) });
    }

    var started = Date.now();
    var token = getToken(false);
    if (!token) {
        log.error('orders.no-token', { merchantOrderId: request.merchantOrderId, ms: Date.now() - started });
        return { ok: false, response: null, error: 'NO_TOKEN', httpStatus: null, ms: Date.now() - started };
    }
    var result = callOrders(body, opts, token);
    var attempts = 1;

    // A 401 usually means the cached token was revoked or rotated; retry once with a fresh one.
    if (!result.ok && result.error === 401) {
        log.warn('orders.unauthorized-retry', { merchantOrderId: request.merchantOrderId });
        token = getToken(true);
        if (token) {
            result = callOrders(body, opts, token);
            attempts = 2;
        }
    }
    var ms = Date.now() - started;

    if (!result.ok) {
        log.error('orders.failed', {
            merchantOrderId: request.merchantOrderId,
            status: result.status,
            http: result.error,
            message: result.errorMessage,
            attempts: attempts,
            ms: ms,
            hint: result.status === 'SERVICE_UNAVAILABLE' ? 'service kount360.pf.orders is disabled or its circuit breaker is open' : null
        });
        return { ok: false, response: null, error: String(result.errorMessage || result.status), httpStatus: result.error || null, ms: ms };
    }

    if (config.isLogPayloads()) {
        log.info('orders.response-body', { merchantOrderId: request.merchantOrderId, body: maskPayload(result.object) });
    }
    log.info('orders.ok', { merchantOrderId: request.merchantOrderId, riskInquiry: request.riskInquiry, attempts: attempts, ms: ms });
    return { ok: true, response: result.object, error: null, httpStatus: 200, ms: ms };
}

module.exports = {
    getToken: getToken,
    sendOrder: sendOrder,
    describeRequest: describeRequest,
    maskPayload: maskPayload
};
