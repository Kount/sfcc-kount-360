'use strict';

/**
 * app.template.afterFooter: SFRA's common/layout/page.isml calls this on every
 * page. The device data collector only needs to run during checkout.
 */

var CHECKOUT_ACTIONS = ['Checkout-Begin'];

/**
 * @param {Object} pdict - page dictionary; SFRA sets pdict.action to the controller-route
 */
function afterFooter(pdict) {
    if (!pdict || CHECKOUT_ACTIONS.indexOf(pdict.action) === -1) {
        return;
    }
    var config = require('*/cartridge/scripts/kount360/config');
    var log = require('*/cartridge/scripts/kount360/logger').get('ddc');
    if (!config.isEnabled()) {
        log.debug('ddc.skipped', { action: pdict.action, reason: 'disabled' });
        return;
    }
    var clientId = config.getClientId();
    if (!clientId) {
        log.warn('ddc.no-client-id', { action: pdict.action, hint: 'set kount360ClientId; device data is not collected' });
        return;
    }
    var deviceSession = require('*/cartridge/scripts/kount360/deviceSession');
    var ISML = require('dw/template/ISML');
    var sessionId = deviceSession.getOrCreate();
    var scriptUrl = config.getEndpoints().ddc + '/collect/sdk?m=' + encodeURIComponent(clientId) + '&s=' + sessionId;
    log.info('ddc.rendered', { action: pdict.action, deviceSession: sessionId, environment: config.getEnvironment(), clientId: clientId });
    ISML.renderTemplate('kount360/deviceDataCollector', {
        kount360Ddc: { scriptUrl: scriptUrl }
    });
}

module.exports = {
    afterFooter: afterFooter
};
