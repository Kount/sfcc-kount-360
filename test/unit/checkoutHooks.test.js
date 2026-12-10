'use strict';

var test = require('node:test');
var assert = require('node:assert/strict');
var sfcc = require('./helpers/sfcc');
var mocks = require('./helpers/mocks');

/**
 * @param {Object} prefs - overrides
 * @returns {Object} config stub
 */
function configStub(prefs) {
    var p = Object.assign({ enabled: true, failOpen: false, logPayloads: false }, prefs);
    return {
        isEnabled: function () { return p.enabled; },
        isFailOpen: function () { return p.failOpen; },
        isLogPayloads: function () { return p.logPayloads; },
        getChannel: function () { return 'REFARCH'; },
        getEnvironment: function () { return 'SANDBOX'; },
        problems: function () { return []; }
    };
}

test.describe('checkout hooks', function () {
    var calls;
    var prefs;
    var clientResult;
    var sessionId;

    function load() {
        return sfcc.load('scripts/hooks/kount360CheckoutHooks', {
            '*/cartridge/scripts/kount360/config': configStub(prefs),
            '*/cartridge/scripts/kount360/deviceSession': {
                current: function () { return sessionId; },
                reset: function () { calls.reset += 1; }
            },
            '*/cartridge/scripts/kount360/client': {
                sendOrder: function (body, options) {
                    calls.send.push({ body: body, options: options });
                    return clientResult;
                }
            }
        });
    }

    test.beforeEach(function () {
        calls = { send: [], reset: 0 };
        prefs = {};
        sessionId = 'sess42';
        clientResult = { ok: true, ms: 120, response: { order: { orderId: 'K1', riskInquiry: { decision: 'APPROVE', omniscore: 10, device: { id: 'D1', browser: 'Chrome', deviceAttributes: { os: 'Mac' }, location: { countryCode: 'US' } } } } } };
        global.session = { privacy: {} };
    });

    test.afterEach(function () { delete global.session; });

    test.it('does nothing when disabled', function () {
        prefs.enabled = false;
        var hooks = load();
        assert.deepEqual(hooks.postAuthorization({}, mocks.order(), {}), {});
        assert.equal(calls.send.length, 0);
        assert.deepEqual(hooks.fraudDetection({}), { status: 'success' });
    });

    test.it('approves: risk inquiry, order updated, success, logged', function () {
        var hooks = load();
        var order = mocks.order();
        hooks.postAuthorization({ error: false }, order, {});

        assert.equal(calls.send.length, 1);
        assert.equal(calls.send[0].options.riskInquiry, true);
        assert.equal(calls.send[0].body.deviceSessionId, 'sess42');
        assert.equal(order.custom.kount360Status, 'APPROVED');
        assert.equal(order.custom.kount360OrderId, 'K1');
        assert.equal(order.custom.kount360DeviceId, 'D1');
        assert.equal(calls.reset, 1, 'device session reset after the order');
        var result = sfcc.logged('checkout.result');
        assert.equal(result.length, 1);
        assert.match(result[0].line, /orderNo=00000201 sfraStatus=success status=APPROVED decision=APPROVE omniscore=10 kountOrderId=K1/);
        assert.match(result[0].line, /v=\d+\.\d+\.\d+ site=TestSite/);
        assert.deepEqual(hooks.fraudDetection({}), { status: 'success' });
    });

    test.it('review: order flagged', function () {
        clientResult.response.order.riskInquiry.decision = 'REVIEW';
        var hooks = load();
        hooks.postAuthorization({}, mocks.order(), {});
        assert.deepEqual(hooks.fraudDetection({}), { status: 'flag' });
    });

    test.it('decline: order failed with an error code', function () {
        clientResult.response.order.riskInquiry.decision = 'DECLINE';
        var hooks = load();
        var order = mocks.order();
        hooks.postAuthorization({}, order, {});
        var result = hooks.fraudDetection({});
        assert.equal(result.status, 'fail');
        assert.equal(result.errorCode, 'kount360');
        assert.equal(order.custom.kount360Status, 'DECLINED');
    });

    test.it('unknown decision: logged as error and handled like an outage', function () {
        clientResult.response.order.riskInquiry.decision = 'MAYBE';
        var hooks = load();
        var order = mocks.order();
        hooks.postAuthorization({}, order, {});
        assert.equal(order.custom.kount360Status, 'UNKNOWN');
        assert.equal(sfcc.logged('checkout.unknown-decision').length, 1);
        assert.deepEqual(hooks.fraudDetection({}), { status: 'flag' });
    });

    test.it('API error: flagged when fail-open is off', function () {
        clientResult = { ok: false, error: 'TIMEOUT', httpStatus: null };
        var hooks = load();
        var order = mocks.order();
        hooks.postAuthorization({}, order, {});
        assert.equal(order.custom.kount360Status, 'ERROR');
        var warn = sfcc.logged('checkout.kount-unavailable');
        assert.equal(warn.length, 1);
        assert.equal(warn[0].level, 'warn');
        assert.match(warn[0].line, /error=TIMEOUT .*failOpen=false sfraStatus=flag/);
        assert.deepEqual(hooks.fraudDetection({}), { status: 'flag' });
    });

    test.it('API error: placed normally when fail-open is on', function () {
        clientResult = { ok: false, error: 'TIMEOUT' };
        prefs.failOpen = true;
        var hooks = load();
        hooks.postAuthorization({}, mocks.order(), {});
        assert.deepEqual(hooks.fraudDetection({}), { status: 'success' });
    });

    test.it('exception: logged with the order number, fail-closed', function () {
        clientResult = null; // sendOrder returns null -> result.ok throws
        var hooks = load();
        hooks.postAuthorization({}, mocks.order(), {});
        var err = sfcc.logged('checkout.exception');
        assert.equal(err.length, 1);
        assert.match(err[0].line, /orderNo=00000201/);
        assert.deepEqual(hooks.fraudDetection({}), { status: 'flag' });
        assert.equal(calls.reset, 1);
    });

    test.it('warns when no device session exists or Kount has no device', function () {
        sessionId = '';
        delete clientResult.response.order.riskInquiry.device;
        load().postAuthorization({}, mocks.order(), {});
        assert.equal(sfcc.logged('checkout.no-device-session').length, 1);

        sessionId = 'sess42';
        load().postAuthorization({}, mocks.order(), {});
        assert.equal(sfcc.logged('checkout.device-not-matched').length, 1);
    });

    test.it('clears a status left over from an earlier attempt', function () {
        global.session.privacy.kount360FraudStatus = 'fail';
        prefs.enabled = false;
        var hooks = load();
        hooks.postAuthorization({}, mocks.order(), {});
        assert.deepEqual(hooks.fraudDetection({}), { status: 'success' });
    });

    test.it('refused payment: reported without a risk inquiry', function () {
        var hooks = load();
        var result = hooks.postAuthorization({ error: true }, mocks.order(), {});
        assert.deepEqual(result, {}, 'must not add an error key; SFRA handles the payment error');
        assert.equal(calls.send.length, 1);
        assert.equal(calls.send[0].options.riskInquiry, false);
        assert.equal(calls.send[0].body.transactions[0].transactionStatus, 'REFUSED');
        assert.deepEqual(hooks.fraudDetection({}), { status: 'success' });
    });
});

test.describe('template hook (device data collector)', function () {
    var rendered;
    var prefs;

    function load() {
        return sfcc.load('scripts/hooks/kount360TemplateHooks', {
            '*/cartridge/scripts/kount360/config': {
                isEnabled: function () { return prefs.enabled; },
                getClientId: function () { return prefs.clientId; },
                getEnvironment: function () { return 'SANDBOX'; },
                getEndpoints: function () { return { ddc: 'https://tst.kaptcha.com' }; }
            },
            '*/cartridge/scripts/kount360/deviceSession': { getOrCreate: function () { return 'abc123'; } },
            'dw/template/ISML': { renderTemplate: function (t, d) { rendered.push({ t: t, d: d }); } }
        });
    }

    test.beforeEach(function () { rendered = []; prefs = { enabled: true, clientId: '903594720695281' }; });

    test.it('renders only on Checkout-Begin', function () {
        load().afterFooter({ action: 'Home-Show' });
        assert.equal(rendered.length, 0);
        load().afterFooter({ action: 'Checkout-Begin' });
        assert.equal(rendered.length, 1);
        assert.equal(rendered[0].d.kount360Ddc.scriptUrl, 'https://tst.kaptcha.com/collect/sdk?m=903594720695281&s=abc123');
        assert.equal(sfcc.logged('ddc.rendered').length, 1);
    });

    test.it('warns and skips without a client ID', function () {
        prefs.clientId = '';
        load().afterFooter({ action: 'Checkout-Begin' });
        assert.equal(rendered.length, 0);
        assert.equal(sfcc.logged('ddc.no-client-id').length, 1);
    });
});
