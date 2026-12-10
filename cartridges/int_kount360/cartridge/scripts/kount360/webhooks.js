'use strict';

/**
 * Validates Kount 360 webhook requests: timestamp within the grace period and
 * an RSA-PSS SHA-256 signature over timestamp + body, verified with the public
 * key from the Kount 360 portal. Same checks as int_kount_360_sfra.
 */

var Signature = require('dw/crypto/Signature');
var StringUtils = require('dw/util/StringUtils');
var logger = require('*/cartridge/scripts/kount360/logger');

var QUEUE_TYPE = 'Kount360WebhookQueue';
var MAX_KEY_LENGTH = 200;

/**
 * @param {string} timestamp - X-Event-Timestamp header
 * @param {number} graceSeconds - allowed clock difference
 * @param {number} nowMs - current time in ms
 * @returns {boolean} true when the timestamp is valid and recent
 */
function isFresh(timestamp, graceSeconds, nowMs) {
    if (!timestamp) {
        return false;
    }
    var eventMs = new Date(timestamp).getTime();
    if (isNaN(eventMs)) {
        return false;
    }
    return Math.abs(nowMs - eventMs) / 1000 <= graceSeconds;
}

/**
 * @param {string} timestamp - X-Event-Timestamp header
 * @param {string} signature - X-Event-Signature header
 * @param {string} body - raw request body
 * @param {string} publicKey - base64 public key
 * @returns {boolean} true when the signature matches
 */
function hasValidSignature(timestamp, signature, body, publicKey) {
    if (!timestamp || !signature || !body || !publicKey) {
        return false;
    }
    try {
        return new Signature().verifySignature(signature, StringUtils.encodeBase64(timestamp + body), publicKey, 'SHA256withRSA/PSS');
    } catch (e) {
        var fields = logger.errorFields(e);
        fields.hint = 'kount360WebhookPublicKey is not a valid base64 RSA public key, or the signature is malformed';
        logger.get('webhook').error('webhook.signature-exception', fields);
        return false;
    }
}

/**
 * @param {{timestamp: string, signature: string, body: string}} input - request data
 * @returns {Object} validation result: {valid, error, reason}
 */
function validate(input) {
    var config = require('*/cartridge/scripts/kount360/config');
    var grace = config.getWebhookGracePeriod();
    if (!input.timestamp) {
        return { valid: false, reason: 'missing-timestamp', error: 'Missing X-Event-Timestamp' };
    }
    if (!isFresh(input.timestamp, grace, Date.now())) {
        return { valid: false, reason: 'expired-timestamp', error: 'Invalid or expired timestamp (grace ' + grace + 's)' };
    }
    if (!input.signature) {
        return { valid: false, reason: 'missing-signature', error: 'Missing X-Event-Signature' };
    }
    if (!config.getWebhookPublicKey()) {
        return { valid: false, reason: 'no-public-key', error: 'kount360WebhookPublicKey is empty' };
    }
    if (!hasValidSignature(input.timestamp, input.signature, input.body, config.getWebhookPublicKey())) {
        return { valid: false, reason: 'bad-signature', error: 'Invalid signature (wrong public key, or body changed in transit)' };
    }
    return { valid: true, reason: null, error: null };
}

/**
 * Queue key: the Kount event ID when present, so a redelivered event lands on
 * the same record instead of being queued twice.
 * @param {Object} event - parsed event (may be empty)
 * @returns {string} custom object key
 */
function queueKey(event) {
    var id = event && event.id ? String(event.id).substring(0, MAX_KEY_LENGTH) : '';
    return id || require('dw/util/UUIDUtils').createUUID();
}

/**
 * Queue the event for the job. Kount 360 expects a fast 2xx; processing the
 * order inline would hold the webhook request open.
 * @param {string} body - raw webhook body
 * @param {Object} event - parsed body (or {})
 * @returns {{queued: boolean, duplicate: boolean, key: string}} result
 */
function enqueue(body, event) {
    var Transaction = require('dw/system/Transaction');
    var CustomObjectMgr = require('dw/object/CustomObjectMgr');
    var key = queueKey(event);
    if (CustomObjectMgr.getCustomObject(QUEUE_TYPE, key)) {
        return { queued: false, duplicate: true, key: key };
    }
    Transaction.wrap(function () {
        var record = CustomObjectMgr.createCustomObject(QUEUE_TYPE, key);
        record.custom.responseBody = body;
    });
    return { queued: true, duplicate: false, key: key };
}

module.exports = {
    QUEUE_TYPE: QUEUE_TYPE,
    isFresh: isFresh,
    hasValidSignature: hasValidSignature,
    validate: validate,
    queueKey: queueKey,
    enqueue: enqueue
};
