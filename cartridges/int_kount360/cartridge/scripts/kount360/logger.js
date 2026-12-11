'use strict';

/**
 * Structured logging for int_kount360.
 *
 * Every line is one event in key=value form so it can be searched in the
 * Business Manager log center, over WebDAV, or in any log tool:
 *
 *   event=checkout.result v=1.0.0 site=RefArch orderNo=00001234 decision=APPROVE ms=412
 *
 * Log files: custom-kount360-*.log (category prefix kount360). Areas:
 *   kount360.checkout   checkout hooks (risk inquiry, SFRA status)
 *   kount360.client     Orders API and token calls
 *   kount360.ddc        device data collector
 *   kount360.webhook    inbound webhook requests
 *   kount360.events     webhook events applied to orders
 *   kount360.job        webhook queue job
 *   kount360.config     configuration problems
 *
 * Set the level per area in Business Manager > Administration > Operations >
 * Custom Log Settings (logger "kount360", or "kount360.<area>"). INFO is the
 * recommended production level; DEBUG adds request summaries and timings.
 * Values that look like secrets are never written (see SECRET_FIELD).
 */

var VERSION = require('./version');

var SECRET_FIELD = /(apikey|publickey|privatekey|token|secret|password|authorization|signature)$/i;

/**
 * @param {*} value - field value
 * @returns {string} value safe for a single log line
 */
function formatValue(value) {
    if (value === null || value === undefined || value === '') {
        return '-';
    }
    var text = typeof value === 'object' ? JSON.stringify(value) : String(value);
    text = text.replace(/[\r\n]+/g, ' ');
    if (text.length > 2000) {
        text = text.substring(0, 2000) + '...(truncated)';
    }
    return /[\s"=]/.test(text) ? '"' + text.replace(/"/g, '\'') + '"' : text;
}

/**
 * @returns {string} current site ID, or "-" outside a site context
 */
function siteId() {
    try {
        return require('dw/system/Site').getCurrent().getID();
    } catch (e) {
        return '-';
    }
}

/**
 * Build the log line. Exposed for tests.
 * @param {string} event - event name, e.g. checkout.result
 * @param {Object} fields - extra key/value pairs
 * @returns {string} log line
 */
function line(event, fields) {
    var parts = ['event=' + event, 'v=' + VERSION, 'site=' + siteId()];
    var data = fields || {};
    Object.keys(data).forEach(function (key) {
        var value = SECRET_FIELD.test(key) && data[key] ? '****' : formatValue(data[key]);
        parts.push(key + '=' + value);
    });
    return parts.join(' ');
}

/**
 * @param {string} area - log area (checkout, client, ddc, webhook, events, job, config)
 * @returns {{debug: Function, info: Function, warn: Function, error: Function, isDebugEnabled: Function}} logger
 */
function get(area) {
    var log = require('dw/system/Logger').getLogger('kount360', 'kount360.' + area);
    /**
     * @param {string} level - debug, info, warn or error
     * @returns {Function} log function (event, fields)
     */
    function writer(level) {
        return function (event, fields) {
            if (level === 'debug' && log.isDebugEnabled && !log.isDebugEnabled()) {
                return;
            }
            log[level]('{0}', line(event, fields));
        };
    }
    return {
        debug: writer('debug'),
        info: writer('info'),
        warn: writer('warn'),
        error: writer('error'),
        isDebugEnabled: function () { return !log.isDebugEnabled || log.isDebugEnabled(); }
    };
}

/**
 * @param {Error} e - caught error
 * @returns {Object} fields describing the error
 */
function errorFields(e) {
    return {
        error: e && e.message ? e.message : String(e),
        file: e && e.fileName ? e.fileName + ':' + e.lineNumber : null,
        stack: e && e.stack ? String(e.stack).split('\n').slice(0, 5).join(' | ') : null
    };
}

module.exports = {
    get: get,
    line: line,
    errorFields: errorFields,
    VERSION: VERSION
};
