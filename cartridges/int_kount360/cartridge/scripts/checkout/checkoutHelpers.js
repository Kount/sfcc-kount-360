'use strict';

/**
 * Extends SFRA's checkoutHelpers (module.superModule) to hold export of orders
 * placed for review. SFRA's placeOrder sets every placed order to export
 * READY, including flagged (Not Confirmed) ones, so an OMS that picks up
 * orders by export status would ship an order Kount 360 has not approved.
 * With kount360HoldExportOnReview on (default), flagged orders are set to
 * NOTEXPORTED; an APPROVE webhook sets them READY again.
 *
 * Every other helper is SFRA's (or the next cartridge's) unchanged.
 */

var base = module.superModule;

/**
 * @param {dw.order.Order} order - order to place
 * @param {Object} fraudDetectionStatus - result of the app.fraud.detection hook
 * @returns {Object} SFRA result {error}
 */
function placeOrder(order, fraudDetectionStatus) {
    var result = base.placeOrder(order, fraudDetectionStatus);
    if (result.error || !fraudDetectionStatus || fraudDetectionStatus.status !== 'flag') {
        return result;
    }
    var config = require('*/cartridge/scripts/kount360/config');
    if (!config.isEnabled() || !config.isHoldExportOnReview()) {
        return result;
    }
    var Order = require('dw/order/Order');
    var Transaction = require('dw/system/Transaction');
    Transaction.wrap(function () {
        order.setExportStatus(Order.EXPORT_STATUS_NOTEXPORTED);
    });
    require('*/cartridge/scripts/kount360/logger').get('checkout').info('checkout.export-held', {
        orderNo: order.orderNo,
        kount360Status: order.custom.kount360Status,
        hint: 'order is Not Confirmed and NOTEXPORTED until Kount 360 approves it'
    });
    return result;
}

var helpers = {};
Object.keys(base).forEach(function (key) {
    helpers[key] = base[key];
});
helpers.placeOrder = placeOrder;

module.exports = helpers;
