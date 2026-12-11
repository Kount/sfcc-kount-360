'use strict';

/* global session */

/**
 * SFRA checkout hooks.
 *
 * app.post.auth runs in CheckoutServices-PlaceOrder right after
 * COHelpers.handlePayments and receives the order. It calls Kount 360 and
 * keeps the resulting SFRA status in session.privacy.
 *
 * app.fraud.detection runs right after in the same request and receives the
 * (already converted) basket. It reads and clears the stored status and
 * returns success, flag or fail, which SFRA uses to place, flag or fail the
 * order.
 */

var logger = require('*/cartridge/scripts/kount360/logger');
var log = logger.get('checkout');
var STATUS_KEY = 'kount360FraudStatus';

/**
 * session.privacy only holds primitives, so only the SFRA status is kept.
 * @param {Object} value - {status: 'success'|'flag'|'fail'}
 */
function remember(value) {
    session.privacy[STATUS_KEY] = value && value.status ? value.status : null;
}

/**
 * Read and clear the status stored by postAuthorization.
 * @returns {Object|null} {status} or null
 */
function recall() {
    var status = session.privacy[STATUS_KEY];
    session.privacy[STATUS_KEY] = null;
    return status ? { status: status } : null;
}

/**
 * @param {Object} handlePaymentResult - result of COHelpers.handlePayments
 * @param {dw.order.Order} order - order created from the basket
 * @param {Object} options - {req, res}
 * @returns {Object} empty object; SFRA treats an object with an `error` key as a failure
 */
function postAuthorization(handlePaymentResult, order, options) { // eslint-disable-line no-unused-vars
    remember(null); // never let a status from an earlier attempt leak into this order
    var config = require('*/cartridge/scripts/kount360/config');
    if (!order) {
        log.warn('checkout.no-order', {});
        return {};
    }
    if (!config.isEnabled()) {
        log.debug('checkout.skipped', { orderNo: order.orderNo, reason: 'disabled', problems: config.problems().join('; ') });
        return {};
    }

    var Transaction = require('dw/system/Transaction');
    var deviceSession = require('*/cartridge/scripts/kount360/deviceSession');
    var orderRequest = require('*/cartridge/scripts/kount360/orderRequest');
    var client = require('*/cartridge/scripts/kount360/client');
    var decision = require('*/cartridge/scripts/kount360/decision');

    var authorized = !(handlePaymentResult && handlePaymentResult.error);
    var sessionId = deviceSession.current();
    var started = Date.now();
    log.info('checkout.start', {
        orderNo: order.orderNo,
        authorized: authorized,
        deviceSession: sessionId,
        environment: config.getEnvironment(),
        channel: config.getChannel(),
        failOpen: config.isFailOpen()
    });
    if (!sessionId) {
        log.warn('checkout.no-device-session', { orderNo: order.orderNo, hint: 'collector did not run on Checkout-Begin (kount360ClientId empty, page cached, or checkout started elsewhere)' });
    }

    try {
        var body = orderRequest.build(order, {
            authorized: authorized,
            deviceSessionId: sessionId,
            channel: config.getChannel()
        });

        if (!authorized) {
            // Same as the legacy cartridge: report the refused payment, no risk decision needed.
            var refused = client.sendOrder(body, { riskInquiry: false });
            log.info('checkout.refused-payment-reported', { orderNo: order.orderNo, ok: refused.ok, error: refused.error, ms: Date.now() - started });
            return {};
        }

        var result = client.sendOrder(body, { riskInquiry: true });
        if (!result.ok) {
            var errorStatus = decision.errorStatus(config.isFailOpen());
            Transaction.wrap(function () {
                decision.persist(order, { error: result.error }, 'ERROR', sessionId);
            });
            log.warn('checkout.kount-unavailable', {
                orderNo: order.orderNo,
                error: result.error,
                http: result.httpStatus,
                failOpen: config.isFailOpen(),
                sfraStatus: errorStatus,
                ms: Date.now() - started
            });
            remember({ status: errorStatus, reason: result.error });
            return {};
        }

        var summary = decision.parse(result.response);
        var mapped = decision.mapDecision(summary.decision);
        Transaction.wrap(function () {
            decision.persist(order, summary, mapped ? mapped.status : 'UNKNOWN', sessionId);
        });
        var sfraStatus = mapped ? mapped.sfra : decision.errorStatus(config.isFailOpen());
        if (!mapped) {
            log.error('checkout.unknown-decision', { orderNo: order.orderNo, decision: summary.decision, kountOrderId: summary.kountOrderId, sfraStatus: sfraStatus });
        }
        log.info('checkout.result', {
            orderNo: order.orderNo,
            sfraStatus: sfraStatus,
            status: mapped ? mapped.status : 'UNKNOWN',
            decision: summary.decision,
            omniscore: summary.omniscore,
            kountOrderId: summary.kountOrderId,
            reasonCode: summary.reasonCode,
            policies: summary.policies,
            deviceId: summary.deviceId,
            device: summary.device,
            deviceSession: sessionId,
            apiMs: result.ms,
            ms: Date.now() - started
        });
        if (sessionId && !summary.deviceId) {
            log.warn('checkout.device-not-matched', { orderNo: order.orderNo, deviceSession: sessionId, kountOrderId: summary.kountOrderId, hint: 'Kount has no device data for this session; check the collector ran and kount360ClientId matches the API key' });
        }
        remember({ status: sfraStatus, decision: summary.decision });
    } catch (e) {
        var fields = logger.errorFields(e);
        fields.orderNo = order.orderNo;
        fields.ms = Date.now() - started;
        log.error('checkout.exception', fields);
        remember({ status: decision.errorStatus(config.isFailOpen()), reason: 'EXCEPTION' });
    } finally {
        deviceSession.reset();
    }
    return {};
}

/**
 * @param {dw.order.Basket} basket - basket (unused; the order result is kept in request.custom)
 * @returns {{status: string, errorCode: string, errorMessage: string}} SFRA fraud status
 */
function fraudDetection(basket) { // eslint-disable-line no-unused-vars
    var stored = recall();
    log.info('checkout.fraud-detection', { sfraStatus: stored ? stored.status : 'success', screened: !!stored });
    if (!stored) {
        return { status: 'success' };
    }
    if (stored.status === 'fail') {
        return {
            status: 'fail',
            errorCode: 'kount360',
            errorMessage: 'Order declined by fraud screening'
        };
    }
    return { status: stored.status };
}

module.exports = {
    postAuthorization: postAuthorization,
    fraudDetection: fraudDetection
};
