'use strict';

var test = require('node:test');
var assert = require('node:assert/strict');
var sfcc = require('./helpers/sfcc');

var ORDER = {
    ORDER_STATUS_CREATED: 0,
    ORDER_STATUS_NEW: 3,
    ORDER_STATUS_OPEN: 4,
    ORDER_STATUS_CANCELLED: 6,
    CONFIRMATION_STATUS_CONFIRMED: 2,
    CONFIRMATION_STATUS_NOTCONFIRMED: 0,
    EXPORT_STATUS_NOTEXPORTED: 0,
    EXPORT_STATUS_EXPORTED: 1,
    EXPORT_STATUS_READY: 2
};

test.describe('webhook events', function () {
    var orders;
    var mgrCalls;

    function makeOrder(status, exportStatus) {
        return {
            status: { value: status, displayValue: 'S' + status },
            exportStatus: { value: exportStatus === undefined ? ORDER.EXPORT_STATUS_NOTEXPORTED : exportStatus },
            confirmationStatus: { displayValue: 'C' },
            custom: {},
            notes: [],
            confirmation: null,
            addNote: function (s, t) { this.notes.push(t); },
            setConfirmationStatus: function (v) { this.confirmation = v; },
            setExportStatus: function (v) { this.export = v; this.exportStatus = { value: v }; }
        };
    }

    var hold;

    function load() {
        return sfcc.load('scripts/kount360/events', {
            '*/cartridge/scripts/kount360/config': { isHoldExportOnReview: function () { return hold; } },
            'dw/order/Order': ORDER,
            'dw/order/OrderMgr': {
                getOrder: function (no) { return orders[no] || null; },
                failOrder: function () { mgrCalls.push('fail'); },
                cancelOrder: function () { mgrCalls.push('cancel'); }
            }
        });
    }

    function event(overrides) {
        return Object.assign({ id: 'e1', eventType: 'Order.StatusChange', merchantOrderId: '1', oldValue: 'REVIEW', newValue: 'APPROVE', eventDate: '2026-12-10T10:00:00Z' }, overrides);
    }

    test.beforeEach(function () { orders = {}; mgrCalls = []; hold = true; });

    test.it('releases a held order for export on APPROVE, but never re-exports', function () {
        orders['1'] = makeOrder(ORDER.ORDER_STATUS_NEW, ORDER.EXPORT_STATUS_EXPORTED);
        load().processEvent(event());
        assert.equal(orders['1'].export, undefined, 'already exported: export status untouched');
        assert.equal(orders['1'].confirmation, ORDER.CONFIRMATION_STATUS_CONFIRMED);
    });

    test.it('holds export when an order goes back to review, unless the setting is off', function () {
        orders['1'] = makeOrder(ORDER.ORDER_STATUS_NEW, ORDER.EXPORT_STATUS_READY);
        load().processEvent(event({ newValue: 'HOLD' }));
        assert.equal(orders['1'].export, ORDER.EXPORT_STATUS_NOTEXPORTED);
        hold = false;
        orders['2'] = makeOrder(ORDER.ORDER_STATUS_NEW, ORDER.EXPORT_STATUS_READY);
        load().processEvent(event({ id: 'e2', merchantOrderId: '2', newValue: 'REVIEW' }));
        assert.equal(orders['2'].export, undefined);
    });

    test.it('confirms a flagged order on APPROVE', function () {
        orders['1'] = makeOrder(ORDER.ORDER_STATUS_NEW);
        var events = load();
        assert.equal(events.processEvent(event()), 'applied');
        assert.equal(orders['1'].confirmation, ORDER.CONFIRMATION_STATUS_CONFIRMED);
        assert.equal(orders['1'].export, ORDER.EXPORT_STATUS_READY);
        assert.equal(orders['1'].custom.kount360Status, 'APPROVED');
        assert.equal(orders['1'].custom.kount360WebhookEventIds, 'e1');
        assert.equal(orders['1'].custom.kount360LastEventDate.toISOString(), '2026-12-10T10:00:00.000Z');
        assert.match(sfcc.logged('events.applied')[0].line, /eventId=e1 merchantOrderId=1 .*action=confirmed-export-ready/);
    });

    test.it('cancels a placed order on DECLINE and fails a created one', function () {
        orders['1'] = makeOrder(ORDER.ORDER_STATUS_NEW);
        orders['2'] = makeOrder(ORDER.ORDER_STATUS_CREATED);
        var events = load();
        events.processEvent(event({ newValue: 'DECLINE' }));
        events.processEvent(event({ id: 'e2', merchantOrderId: '2', newValue: 'DECLINE' }));
        assert.deepEqual(mgrCalls, ['cancel', 'fail']);
        assert.equal(orders['1'].custom.kount360Status, 'DECLINED');
    });

    test.it('does not cancel an order that is already cancelled, and says so', function () {
        orders['1'] = makeOrder(ORDER.ORDER_STATUS_CANCELLED);
        load().processEvent(event({ newValue: 'DECLINE' }));
        assert.deepEqual(mgrCalls, []);
        assert.match(sfcc.logged('events.applied')[0].line, /action=decline-not-applied-status-6/);
    });

    test.it('maps HOLD to REVIEW', function () {
        orders['1'] = makeOrder(ORDER.ORDER_STATUS_NEW);
        load().processEvent(event({ newValue: 'HOLD' }));
        assert.equal(orders['1'].confirmation, ORDER.CONFIRMATION_STATUS_NOTCONFIRMED);
        assert.equal(orders['1'].custom.kount360Status, 'REVIEW');
    });

    test.it('ignores a redelivered event (same id)', function () {
        orders['1'] = makeOrder(ORDER.ORDER_STATUS_NEW);
        var events = load();
        assert.equal(events.processEvent(event()), 'applied');
        assert.equal(events.processEvent(event()), 'duplicate');
        assert.equal(orders['1'].notes.length, 1);
    });

    test.it('skips an event older than the last applied one', function () {
        orders['1'] = makeOrder(ORDER.ORDER_STATUS_NEW);
        var events = load();
        events.processEvent(event({ id: 'new', newValue: 'DECLINE', eventDate: '2026-12-10T11:00:00Z' }));
        assert.equal(events.processEvent(event({ id: 'old', newValue: 'APPROVE', eventDate: '2026-12-10T10:00:00Z' })), 'stale');
        assert.equal(orders['1'].custom.kount360Status, 'DECLINED');
        assert.equal(sfcc.logged('events.stale')[0].level, 'warn');
    });

    test.it('keeps only the last 20 event ids', function () {
        orders['1'] = makeOrder(ORDER.ORDER_STATUS_NEW);
        var events = load();
        for (var i = 0; i < 25; i++) {
            events.processEvent(event({ id: 'id' + i, eventDate: null }));
        }
        var ids = orders['1'].custom.kount360WebhookEventIds.split(',');
        assert.equal(ids.length, 20);
        assert.equal(ids[19], 'id24');
    });

    function update(oldV, newV, overrides) {
        var fields = [{ name: 'order.riskInquiry.decision', oldValue: oldV, newValue: newV }];
        return Object.assign({ id: 'u1', eventType: 'Order.Update', merchantOrderId: '1', orderId: 'K1', eventDateTime: '2026-12-10T10:00:00Z', fields: fields }, overrides);
    }

    test.it('Order.Update: applies a decision change like Shopify does', function () {
        orders['1'] = makeOrder(ORDER.ORDER_STATUS_NEW);
        assert.equal(load().processEvent(update('REVIEW', 'APPROVE')), 'applied');
        assert.equal(orders['1'].custom.kount360Status, 'APPROVED');
        assert.equal(orders['1'].custom.kount360LastEventDate.toISOString(), '2026-12-10T10:00:00.000Z');
        orders['2'] = makeOrder(ORDER.ORDER_STATUS_NEW);
        load().processEvent(update('REVIEW', 'DECLINE', { id: 'u2', merchantOrderId: '2' }));
        assert.deepEqual(mgrCalls, ['cancel']);
    });

    test.it('Order.Update: ignores non-decision fields, final old decisions and unspecified', function () {
        orders['1'] = makeOrder(ORDER.ORDER_STATUS_NEW);
        var events = load();
        assert.equal(events.processEvent(update('REVIEW', 'APPROVE', { fields: [{ name: 'order.tags', newValue: 'x' }] })), 'ignored');
        assert.equal(events.processEvent(update('APPROVE', 'DECLINE')), 'ignored');
        assert.equal(events.processEvent(update('DECLINE', 'APPROVE')), 'ignored');
        assert.equal(events.processEvent(update('REVIEW', 'GUIDANCE_UNSPECIFIED')), 'ignored');
        assert.equal(orders['1'].notes.length, 0);
    });

    test.it('reports unknown orders, statuses and event types', function () {
        var events = load();
        assert.equal(events.processEvent(event({ merchantOrderId: 'nope' })), 'unknown-order');
        orders['1'] = makeOrder(ORDER.ORDER_STATUS_NEW);
        assert.equal(events.processEvent(event({ newValue: 'WHATEVER' })), 'unknown-status');
        assert.equal(events.processEvent({ eventType: 'Other' }), 'ignored');
        assert.equal(events.processEvent(null), 'ignored');
    });
});

test.describe('webhook queue job', function () {
    var records;
    var removed;
    var processResult;

    function record(id, attempts) {
        return { creationDate: new Date(), custom: { ID: id, responseBody: JSON.stringify({ id: id }), attempts: attempts } };
    }

    function load() {
        return sfcc.load('scripts/jobs/processWebhookQueue', {
            'dw/object/CustomObjectMgr': {
                queryCustomObjects: function () {
                    var i = 0;
                    return {
                        count: records.length,
                        hasNext: function () { return i < records.length; },
                        next: function () { i += 1; return records[i - 1]; },
                        close: function () {}
                    };
                },
                remove: function (r) { removed.push(r.custom.ID); }
            },
            'dw/system/Status': function Status(status, code, msg) { this.status = status; this.code = code || 'OK'; this.message = msg; },
            '*/cartridge/scripts/kount360/events': {
                processEvent: function (e) {
                    if (processResult[e.id] instanceof Error) { throw processResult[e.id]; }
                    return processResult[e.id] || 'applied';
                }
            }
        });
    }

    test.beforeEach(function () { records = []; removed = []; processResult = {}; });

    test.it('applies and removes every record, with counts in the summary', function () {
        records = [record('a'), record('b'), record('c')];
        processResult = { b: 'duplicate', c: 'unknown-order' };
        var status = load().execute({});
        assert.equal(status.code, 'OK');
        assert.deepEqual(removed, ['a', 'b', 'c']);
        assert.match(sfcc.logged('job.done')[0].line, /total=3 applied=1 duplicate=1 stale=0 unknownOrder=1/);
    });

    test.it('keeps a failing record, counts the attempt and stores the error', function () {
        records = [record('a'), record('b', 2)];
        processResult = { b: new Error('lock timeout') };
        var status = load().execute({});
        assert.equal(status.code, 'PARTIAL');
        assert.deepEqual(removed, ['a']);
        assert.equal(records[1].custom.attempts, 3);
        assert.equal(records[1].custom.lastError, 'lock timeout');
        assert.match(sfcc.logged('job.record-failed')[0].line, /error="lock timeout".*queueKey=b attempts=3/);
    });

    test.it('parks a record after MaxAttempts and leaves it in the queue', function () {
        records = [record('a', 5)];
        var status = load().execute({ MaxAttempts: 5 });
        assert.equal(status.code, 'PARTIAL');
        assert.deepEqual(removed, []);
        assert.equal(sfcc.logged('job.record-parked').length, 1);
    });
});
