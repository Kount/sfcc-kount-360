'use strict';

/**
 * Dev only (not shipped): writes orders (from a given order number, or from the last 3 days) with their Kount
 * custom attributes, statuses and notes to Impex/src/kount360dev so they can be
 * read over WebDAV. The OCAPI Data API has no GET for orders.
 */

var OrderMgr = require('dw/order/OrderMgr');
var File = require('dw/io/File');
var FileWriter = require('dw/io/FileWriter');
var Site = require('dw/system/Site');
var Status = require('dw/system/Status');

/**
 * @param {dw.order.Order} order - order
 * @returns {Object} summary
 */
function describe(order) {
    var custom = {};
    var keys = Object.keys(order.custom);
    for (var i = 0; i < keys.length; i++) {
        if (/^kount/i.test(keys[i])) {
            var v = order.custom[keys[i]];
            if (v instanceof Date) {
                v = v.toISOString();
            } else if (v && typeof v === 'object' && 'value' in v) {
                v = v.value;
            }
            custom[keys[i]] = v;
        }
    }
    var notes = order.getNotes().toArray().map(function (n) { return n.subject + ': ' + n.text; });
    return {
        orderNo: order.orderNo,
        created: order.creationDate.toISOString(),
        status: order.status.displayValue,
        confirmationStatus: order.confirmationStatus.displayValue,
        exportStatus: order.exportStatus.displayValue,
        email: order.customerEmail,
        total: order.totalGrossPrice.value + ' ' + order.currencyCode,
        custom: custom,
        notes: notes
    };
}

/**
 * Read Impex/src/kount360dev/request-SITE.json ({"fromOrderNo": "00000101"}), if present.
 * @param {dw.io.File} dir - kount360dev folder
 * @returns {Object} request
 */
function readRequest(dir) {
    var file = new File(dir, 'request-' + Site.getCurrent().getID() + '.json');
    if (!file.exists()) {
        return {};
    }
    var FileReader = require('dw/io/FileReader');
    var reader = new FileReader(file, 'UTF-8');
    var text = reader.readString();
    reader.close();
    try {
        return JSON.parse(text) || {};
    } catch (e) {
        return {};
    }
}

/**
 * Orders by number from fromOrderNo upward, stopping after 10 numbers in a row
 * that do not exist. Uses OrderMgr.getOrder, so it sees orders immediately and
 * in every status; searchOrders depends on the order search index, which lags.
 * @param {string} fromOrderNo - first order number, e.g. 00000101
 * @returns {Array} order summaries
 */
function scan(fromOrderNo) {
    var out = [];
    var width = fromOrderNo.length;
    var n = parseInt(fromOrderNo, 10);
    var misses = 0;
    var no;
    var order;
    while (misses < 10 && out.length < 500) {
        no = String(n);
        while (no.length < width) {
            no = '0' + no;
        }
        order = OrderMgr.getOrder(no);
        if (order) {
            out.push(describe(order));
            misses = 0;
        } else {
            misses += 1;
        }
        n += 1;
    }
    return out;
}

/**
 * @returns {dw.system.Status} status
 */
function execute() {
    var dir = new File(File.IMPEX + '/src/kount360dev');
    dir.mkdirs();
    var request = readRequest(dir);
    if (request.fromOrderNo) {
        var scanned = scan(String(request.fromOrderNo));
        scanned.sort(function (a, b) { return a.orderNo < b.orderNo ? 1 : -1; });
        var w = new FileWriter(new File(dir, 'orders-' + Site.getCurrent().getID() + '.json'), 'UTF-8');
        w.write(JSON.stringify(scanned, null, 2));
        w.close();
        return new Status(Status.OK, 'OK', scanned.length + ' orders from ' + request.fromOrderNo);
    }

    var since = new Date(Date.now() - (3 * 24 * 3600 * 1000));
    var Order = require('dw/order/Order');
    var out = [];
    var seen = {};
    // searchOrders skips CREATED and FAILED orders unless the query names the status.
    var queries = [
        ['creationDate >= {0}', since],
        ['creationDate >= {0} AND status = {1}', since, Order.ORDER_STATUS_FAILED],
        ['creationDate >= {0} AND status = {1}', since, Order.ORDER_STATUS_CREATED]
    ];
    queries.forEach(function (q) {
        var it = OrderMgr.searchOrders.apply(OrderMgr, [q[0], 'creationDate desc'].concat(q.slice(1)));
        while (it.hasNext()) {
            var order = it.next();
            if (!seen[order.orderNo]) {
                seen[order.orderNo] = true;
                out.push(describe(order));
            }
        }
        it.close();
    });
    out.sort(function (a, b) { return a.orderNo < b.orderNo ? 1 : -1; });
    var writer = new FileWriter(new File(dir, 'orders-' + Site.getCurrent().getID() + '.json'), 'UTF-8');
    writer.write(JSON.stringify(out, null, 2));
    writer.close();
    return new Status(Status.OK, 'OK', out.length + ' orders');
}

module.exports = { execute: execute };
