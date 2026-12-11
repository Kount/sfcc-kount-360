'use strict';

/**
 * Reads the Orders API response, stores the result on the order and turns the
 * Kount 360 decision into the SFRA fraud detection status.
 *
 * SFRA app.fraud.detection statuses:
 *   success -> order placed and confirmed
 *   flag    -> order placed, confirmation status NOT_CONFIRMED (manual review)
 *   fail    -> order failed, shopper sees the error page
 */

var DECISIONS = {
    APPROVE: { status: 'APPROVED', sfra: 'success' },
    REVIEW: { status: 'REVIEW', sfra: 'flag' },
    DECLINE: { status: 'DECLINED', sfra: 'fail' }
};

/**
 * @param {Object} response - Orders API response body
 * @returns {Object} summary: {kountOrderId, deviceId, device, decision, omniscore, reasonCode, policies}
 */
function parse(response) {
    var order = (response && response.order) || {};
    var risk = order.riskInquiry || {};
    var policies = [];
    var executed = risk.segmentExecuted && risk.segmentExecuted.policiesExecuted;
    if (executed && executed.length) {
        for (var i = 0; i < executed.length; i++) {
            if (executed[i] && executed[i].name) {
                policies.push(executed[i].name);
            }
        }
    }
    var device = risk.device || {};
    var attrs = device.deviceAttributes || {};
    var location = device.location || {};
    return {
        kountOrderId: order.orderId || null,
        deviceId: device.id || null,
        device: device.id ? [attrs.os, device.browser, location.countryCode].filter(Boolean).join(' / ') : '',
        decision: risk.decision ? String(risk.decision).toUpperCase() : null,
        omniscore: typeof risk.omniscore === 'number' ? risk.omniscore : null,
        reasonCode: risk.reasonCode || null,
        policies: policies.join(', ')
    };
}

/**
 * @param {string} decision - APPROVE, REVIEW or DECLINE
 * @returns {{status: string, sfra: string}|null} mapping
 */
function mapDecision(decision) {
    return DECISIONS[decision] || null;
}

/**
 * One-line description for order notes and logs.
 * @param {Object} summary - output of parse()
 * @param {string} status - kount360Status value
 * @param {string} deviceSessionId - session ID sent to Kount
 * @returns {string} description
 */
function describe(summary, status, deviceSessionId) {
    return 'status=' + status +
        ' decision=' + (summary.decision || '-') +
        ' omniscore=' + (summary.omniscore === null || summary.omniscore === undefined ? '-' : summary.omniscore) +
        ' kountOrderId=' + (summary.kountOrderId || '-') +
        ' device=' + (summary.deviceId ? summary.deviceId + ' (' + summary.device + ')' : 'none') +
        ' session=' + (deviceSessionId || '-') +
        (summary.reasonCode ? ' reason=' + summary.reasonCode : '') +
        (summary.policies ? ' policies=' + summary.policies : '') +
        (summary.error ? ' error=' + summary.error : '');
}

/**
 * SFRA status to use when Kount 360 could not give a decision.
 * @param {boolean} failOpen - merchant preference
 * @returns {string} success or flag
 */
function errorStatus(failOpen) {
    return failOpen ? 'success' : 'flag';
}

/**
 * Write the result to the order. Must run inside a transaction.
 * @param {dw.order.Order} order - order
 * @param {Object} summary - output of parse(), or {} on error
 * @param {string} status - value for kount360Status
 * @param {string} deviceSessionId - device session ID sent to Kount
 */
function persist(order, summary, status, deviceSessionId) {
    var c = order.custom;
    c.kount360Status = status;
    c.kount360DeviceSessionId = deviceSessionId || null;
    if (summary.kountOrderId) { c.kount360OrderId = summary.kountOrderId; }
    if (summary.decision) { c.kount360Decision = summary.decision; }
    if (summary.omniscore !== null && summary.omniscore !== undefined) { c.kount360Omniscore = summary.omniscore; }
    if (summary.reasonCode) { c.kount360ReasonCode = summary.reasonCode; }
    if (summary.policies) { c.kount360PolicyNames = summary.policies; }
    if (summary.deviceId) { c.kount360DeviceId = summary.deviceId; }
    order.addNote('Kount 360', describe(summary, status, deviceSessionId));
}

module.exports = {
    parse: parse,
    mapDecision: mapDecision,
    persist: persist,
    describe: describe,
    errorStatus: errorStatus
};
