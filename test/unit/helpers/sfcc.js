'use strict';

/**
 * Loads cartridge modules in Node with SFCC APIs replaced by stubs.
 * No npm packages are needed: tests use node:test and node:assert.
 *
 *   var sfcc = require('../helpers/sfcc');
 *   var events = sfcc.load('scripts/kount360/events', { 'dw/order/OrderMgr': {...} });
 *   sfcc.logs  // lines written through the kount360 logger
 *
 * Resolution while a test runs:
 *   - a request found in the stubs passed to load() returns the stub
 *   - '*\/cartridge/...' resolves to cartridges/int_kount360/cartridge/...
 *   - 'dw/system/Logger' and 'dw/system/Site' have default stubs that record logs
 *   - any other 'dw/...' request throws, so a missing stub is obvious
 */

var Module = require('module');
var path = require('path');

var CARTRIDGE = path.resolve(__dirname, '../../../cartridges/int_kount360');
var originalLoad = Module._load;
var stubs = {};
var logs = [];

/**
 * @param {string} area - logger category
 * @returns {Object} dw.system.Log stand-in
 */
function makeLog(area) {
    function writer(level) {
        return function (fmt, arg) {
            logs.push({ level: level, category: area, line: String(fmt).replace('{0}', arg) });
        };
    }
    return {
        debug: writer('debug'),
        info: writer('info'),
        warn: writer('warn'),
        error: writer('error'),
        isDebugEnabled: function () { return true; }
    };
}

var defaults = {
    'dw/system/Logger': { getLogger: function (prefix, category) { return makeLog(category); } },
    'dw/system/Site': { getCurrent: function () { return { getID: function () { return 'TestSite'; } }; } },
    'dw/system/Transaction': { wrap: function (fn) { return fn(); } }
};

// SFCC's module.superModule: the same module from the next cartridge on the
// path. Tests provide it as the stub named 'superModule'.
Object.defineProperty(Module.prototype, 'superModule', {
    configurable: true,
    get: function () { return stubs.superModule; }
});

Module._load = function (request, parent, isMain) {
    if (Object.prototype.hasOwnProperty.call(stubs, request)) {
        return stubs[request];
    }
    if (request.indexOf('*/cartridge/') === 0) {
        return originalLoad.call(this, path.join(CARTRIDGE, request.substring(2)), parent, isMain);
    }
    if (Object.prototype.hasOwnProperty.call(defaults, request)) {
        return defaults[request];
    }
    if (request.indexOf('dw/') === 0 || request === 'server') {
        throw new Error('No stub for SFCC module "' + request + '"');
    }
    return originalLoad.apply(this, arguments);
};

/**
 * Remove cartridge modules from the require cache so each load() gets fresh
 * module state and the current stubs.
 */
function clearCache() {
    Object.keys(require.cache).forEach(function (file) {
        if (file.indexOf(CARTRIDGE) === 0) {
            delete require.cache[file];
        }
    });
}

/**
 * @param {string} modulePath - path below cartridges/int_kount360/cartridge, e.g. scripts/kount360/events
 * @param {Object} moduleStubs - request -> stub
 * @returns {*} module exports
 */
function load(modulePath, moduleStubs) {
    stubs = moduleStubs || {};
    logs.length = 0;
    clearCache();
    return require(path.join(CARTRIDGE, 'cartridge', modulePath));
}

/**
 * @param {string} event - event name, e.g. checkout.result
 * @returns {Array<Object>} matching log entries
 */
function logged(event) {
    return logs.filter(function (l) { return l.line.indexOf('event=' + event + ' ') === 0 || l.line === 'event=' + event; });
}

module.exports = {
    load: load,
    logs: logs,
    logged: logged,
    CARTRIDGE: CARTRIDGE
};
