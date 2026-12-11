'use strict';

/* global session */

/**
 * Device data collector session ID. Kount 360 requires ^[0-9A-Za-z]*$, and the
 * same value must be passed to the collector script and to the Orders API.
 * The ID lives in session.privacy so it survives the checkout steps and is
 * cleared after each order.
 */

var MAX_LENGTH = 32;

/**
 * @param {string} value - candidate ID
 * @returns {string} value with everything except letters and digits removed
 */
function sanitize(value) {
    return String(value || '').replace(/[^0-9A-Za-z]/g, '').substring(0, MAX_LENGTH);
}

/**
 * @returns {string} existing session ID, or a new one stored in the session
 */
function getOrCreate() {
    var id = sanitize(session.privacy.kount360SessionId);
    if (!id) {
        var UUIDUtils = require('dw/util/UUIDUtils');
        id = sanitize(UUIDUtils.createUUID());
        session.privacy.kount360SessionId = id;
    }
    return id;
}

/**
 * @returns {string} current session ID or empty string
 */
function current() {
    return sanitize(session.privacy.kount360SessionId);
}

/**
 * Forget the ID so the next checkout collects fresh device data.
 */
function reset() {
    session.privacy.kount360SessionId = null;
}

module.exports = {
    sanitize: sanitize,
    getOrCreate: getOrCreate,
    current: current,
    reset: reset
};
