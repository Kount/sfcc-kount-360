'use strict';

/**
 * Applies Kount 360 webhook events to orders.
 *
 * With the SFRA hook flow, orders are never left in CREATED: APPROVE orders
 * are placed and confirmed, REVIEW orders are placed with confirmation status
 * NOT_CONFIRMED. A later Order.StatusChange event resolves the review.
 *
 * Events are idempotent: the last event IDs are kept on the order
 * (kount360WebhookEventIds) and an event older than the last applied one
 * (kount360LastEventDate) is skipped, so redelivered or out-of-order events do
 * not change the order again.
 */

var Order = require('dw/order/Order');
var OrderMgr = require('dw/order/OrderMgr');
var Transaction = require('dw/system/Transaction');
var log = require('*/cartridge/scripts/kount360/logger').get('events');

var STATUS_BY_DECISION = { APPROVE: 'APPROVED', DECLINE: 'DECLINED', REVIEW: 'REVIEW' };
var MAX_EVENT_IDS = 20;

var RESULT = {
    APPLIED: 'applied',
    DUPLICATE: 'duplicate',
    STALE: 'stale',
    UNKNOWN_ORDER: 'unknown-order',
    UNKNOWN_STATUS: 'unknown-status',
    IGNORED: 'ignored'
};

/**
 * @param {Object} custom - order.custom
 * @returns {Array<string>} event IDs already applied
 */
function seenIds(custom) {
    var raw = custom.kount360WebhookEventIds;
    return raw ? String(raw).split(',').filter(Boolean) : [];
}

/**
 * @param {Object} custom - order.custom
 * @param {string} id - event ID
 * @returns {string} new value for kount360WebhookEventIds
 */
function withId(custom, id) {
    var ids = seenIds(custom);
    if (id) {
        ids.push(String(id).replace(/,/g, ''));
    }
    return ids.slice(-MAX_EVENT_IDS).join(',');
}

/**
 * @param {*} value - date string or Date
 * @returns {number|null} epoch ms or null
 */
function toMs(value) {
    if (!value) {
        return null;
    }
    var ms = new Date(value).getTime();
    return isNaN(ms) ? null : ms;
}

/**
 * @returns {boolean} true when orders under review must not be exported
 */
function holdExport() {
    return require('*/cartridge/scripts/kount360/config').isHoldExportOnReview();
}

/**
 * @param {dw.order.Order} order - order
 * @param {string} decision - APPROVE, DECLINE or REVIEW
 * @param {Object} event - webhook event
 * @returns {string} action taken on the order
 */
function applyStatusChange(order, decision, event) {
    var status = order.status.value;
    var custom = order.custom;
    var action = 'status-only';
    Transaction.wrap(function () {
        custom.kount360Decision = decision;
        custom.kount360Status = STATUS_BY_DECISION[decision];
        custom.kount360WebhookEventIds = withId(custom, event.id);
        var eventMs = toMs(event.eventDate);
        if (eventMs) {
            custom.kount360LastEventDate = new Date(eventMs);
        }
        order.addNote('Kount 360', 'Status change ' + (event.oldValue || '?') + ' -> ' + decision + (event.id ? ' (event ' + event.id + ')' : ''));

        if (decision === 'APPROVE' && (status === Order.ORDER_STATUS_NEW || status === Order.ORDER_STATUS_OPEN)) {
            order.setConfirmationStatus(Order.CONFIRMATION_STATUS_CONFIRMED);
            // release an order held by the cartridge; never re-export one that was already exported
            if (order.exportStatus && order.exportStatus.value === Order.EXPORT_STATUS_NOTEXPORTED) {
                order.setExportStatus(Order.EXPORT_STATUS_READY);
                action = 'confirmed-export-ready';
            } else {
                action = 'confirmed';
            }
        } else if (decision === 'REVIEW') {
            order.setConfirmationStatus(Order.CONFIRMATION_STATUS_NOTCONFIRMED);
            action = 'not-confirmed';
            if (holdExport() && order.exportStatus && order.exportStatus.value === Order.EXPORT_STATUS_READY) {
                order.setExportStatus(Order.EXPORT_STATUS_NOTEXPORTED);
                action = 'not-confirmed-export-held';
            }
        }
    });

    if (decision === 'DECLINE') {
        Transaction.wrap(function () {
            if (status === Order.ORDER_STATUS_CREATED) {
                OrderMgr.failOrder(order, false);
                action = 'failed';
            } else if (status === Order.ORDER_STATUS_NEW || status === Order.ORDER_STATUS_OPEN) {
                OrderMgr.cancelOrder(order);
                action = 'cancelled';
            } else {
                action = 'decline-not-applied-status-' + status;
            }
        });
    }
    return action;
}

/**
 * @param {Object} event - Order.StatusChange event
 * @returns {string} RESULT value
 */
function handleStatusChange(event) {
    var fields = {
        eventId: event.id,
        merchantOrderId: event.merchantOrderId,
        kountOrderId: event.kountOrderId,
        oldValue: event.oldValue,
        newValue: event.newValue,
        eventDate: event.eventDate
    };
    var order = OrderMgr.getOrder(event.merchantOrderId);
    if (!order) {
        fields.hint = 'order not in this site; check the webhook URL site ID';
        log.warn('events.unknown-order', fields);
        return RESULT.UNKNOWN_ORDER;
    }
    var decision = String(event.newValue || '').toUpperCase();
    if (decision === 'HOLD') {
        decision = 'REVIEW';
    }
    if (!STATUS_BY_DECISION[decision]) {
        log.warn('events.unknown-status', fields);
        return RESULT.UNKNOWN_STATUS;
    }
    fields.orderStatus = order.status.displayValue;
    fields.confirmation = order.confirmationStatus.displayValue;
    fields.currentStatus = order.custom.kount360Status;

    if (event.id && seenIds(order.custom).indexOf(String(event.id)) !== -1) {
        log.info('events.duplicate', fields);
        return RESULT.DUPLICATE;
    }
    var lastMs = toMs(order.custom.kount360LastEventDate);
    var eventMs = toMs(event.eventDate);
    if (lastMs && eventMs && eventMs < lastMs) {
        fields.lastEventDate = new Date(lastMs).toISOString();
        log.warn('events.stale', fields);
        return RESULT.STALE;
    }

    fields.action = applyStatusChange(order, decision, event);
    fields.nowStatus = order.status.displayValue;
    fields.nowConfirmation = order.confirmationStatus.displayValue;
    log.info('events.applied', fields);
    return RESULT.APPLIED;
}

var DECISION_FIELD = 'order.riskInquiry.decision';
var FINAL_DECISIONS = ['APPROVE', 'DECLINE'];

/**
 * Order.Update (what Kount's hosted Shopify, BigCommerce and WooCommerce
 * integrations subscribe to): a list of changed fields. Same rules as
 * tpa-common/pkg/ens/processor.go: only decision changes are applied, a
 * change away from a final APPROVE/DECLINE is ignored, GUIDANCE_UNSPECIFIED
 * is ignored.
 * @param {Object} event - Order.Update event
 * @returns {string} RESULT value
 */
function handleOrderUpdate(event) {
    var fields = event.fields || [];
    var change = null;
    for (var i = 0; i < fields.length; i++) {
        if (fields[i] && fields[i].name === DECISION_FIELD) {
            change = fields[i];
        }
    }
    var info = { eventId: event.id, merchantOrderId: event.merchantOrderId, kountOrderId: event.orderId, fields: fields.map(function (f) { return f && f.name; }).join(',') };
    if (!change || !change.newValue) {
        info.reason = 'no decision change';
        log.info('events.ignored', info);
        return RESULT.IGNORED;
    }
    var oldValue = String(change.oldValue || '').toUpperCase();
    var newValue = String(change.newValue).toUpperCase();
    info.oldValue = oldValue;
    info.newValue = newValue;
    if (FINAL_DECISIONS.indexOf(oldValue) !== -1) {
        info.reason = 'old decision is final';
        log.info('events.ignored', info);
        return RESULT.IGNORED;
    }
    if (newValue === 'GUIDANCE_UNSPECIFIED') {
        info.reason = 'new decision unspecified';
        log.info('events.ignored', info);
        return RESULT.IGNORED;
    }
    return handleStatusChange({
        id: event.id,
        merchantOrderId: event.merchantOrderId,
        kountOrderId: event.orderId,
        oldValue: oldValue,
        newValue: newValue,
        eventDate: event.eventDateTime
    });
}

var handlers = {
    'Order.Update': handleOrderUpdate,
    'Order.StatusChange': handleStatusChange
};

/**
 * @param {Object} event - parsed webhook body
 * @returns {string} RESULT value
 */
function processEvent(event) {
    var handler = event && handlers[event.eventType];
    if (!handler) {
        log.info('events.ignored', { eventId: event && event.id, eventType: event && event.eventType, merchantOrderId: event && event.merchantOrderId });
        return RESULT.IGNORED;
    }
    return handler(event);
}

module.exports = {
    RESULT: RESULT,
    processEvent: processEvent
};
