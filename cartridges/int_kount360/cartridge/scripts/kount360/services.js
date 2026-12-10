'use strict';

/**
 * Service definitions. Both services must exist in Business Manager
 * (metadata_kount360_standalone/services.xml) for their profiles (timeouts)
 * and logging switches; URLs are set here from config.
 */

var LocalServiceRegistry = require('dw/svc/LocalServiceRegistry');
var config = require('*/cartridge/scripts/kount360/config');

/**
 * Hide credentials and tokens in service communication logs.
 * @param {string} msg - log message
 * @returns {string} masked message
 */
function maskSecrets(msg) {
    if (!msg) {
        return msg;
    }
    return String(msg)
        .replace(/(Authorization["']?\s*[:=]\s*["']?(?:Basic|Bearer)\s+)[^"'\s,}]+/gi, '$1****')
        .replace(/("access_token"\s*:\s*")[^"]+/gi, '$1****');
}

var authService = LocalServiceRegistry.createService('kount360.pf.auth', {
    createRequest: function (svc) {
        svc.setURL(config.getEndpoints().auth);
        svc.setRequestMethod('POST');
        svc.addHeader('Content-Type', 'application/x-www-form-urlencoded');
        svc.addHeader('Authorization', 'Basic ' + config.getApiKey());
        svc.addParam('grant_type', 'client_credentials');
        svc.addParam('scope', 'k1_integration_api');
        return '';
    },
    parseResponse: function (svc, response) {
        return JSON.parse(response.text);
    },
    filterLogMessage: maskSecrets
});

var ordersService = LocalServiceRegistry.createService('kount360.pf.orders', {
    /**
     * @param {dw.svc.HTTPService} svc - service
     * @param {{body: Object, token: string, riskInquiry: boolean, method: string, kountOrderId: string}} args - call arguments
     * @returns {string} request body
     */
    createRequest: function (svc, args) {
        var url = config.getEndpoints().orders;
        if (args.kountOrderId) {
            url += '/' + encodeURIComponent(args.kountOrderId);
        }
        url += '?riskInquiry=' + (args.riskInquiry ? 'true' : 'false');
        svc.setURL(url);
        svc.setRequestMethod(args.method || 'POST');
        svc.addHeader('Content-Type', 'application/json');
        svc.addHeader('Authorization', 'Bearer ' + args.token);
        return JSON.stringify(args.body);
    },
    parseResponse: function (svc, response) {
        return response.text ? JSON.parse(response.text) : null;
    },
    filterLogMessage: maskSecrets
});

module.exports = {
    maskSecrets: maskSecrets,
    authService: authService,
    ordersService: ordersService
};
