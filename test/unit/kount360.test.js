'use strict';

var test = require('node:test');
var assert = require('node:assert/strict');
var sfcc = require('./helpers/sfcc');
var mocks = require('./helpers/mocks');

var RESPONSE = {
    version: 'v2',
    order: {
        orderId: 'DJNP9K75NJML5LCC',
        merchantOrderId: '00000201',
        riskInquiry: {
            decision: 'APPROVE',
            omniscore: 22.9,
            reasonCode: '',
            segmentExecuted: { policiesExecuted: [{ id: 'p1', name: 'Velocity' }, { id: 'p2', name: 'Geo' }] }
        }
    }
};

test.describe('decision', function () {
    var decision = sfcc.load('scripts/kount360/decision');

    test.it('parses the Orders API response', function () {
        assert.deepEqual(decision.parse(RESPONSE), {
            kountOrderId: 'DJNP9K75NJML5LCC',
            deviceId: null,
            device: '',
            decision: 'APPROVE',
            omniscore: 22.9,
            reasonCode: null,
            policies: 'Velocity, Geo'
        });
    });

    test.it('tolerates an empty response', function () {
        assert.deepEqual(decision.parse(null), { kountOrderId: null, deviceId: null, device: '', decision: null, omniscore: null, reasonCode: null, policies: '' });
    });

    test.it('maps Kount decisions to SFRA fraud statuses', function () {
        assert.equal(decision.mapDecision('APPROVE').sfra, 'success');
        assert.equal(decision.mapDecision('REVIEW').sfra, 'flag');
        assert.equal(decision.mapDecision('DECLINE').sfra, 'fail');
        assert.equal(decision.mapDecision('SOMETHING'), null);
    });

    test.it('flags orders on errors unless fail-open is set', function () {
        assert.equal(decision.errorStatus(false), 'flag');
        assert.equal(decision.errorStatus(true), 'success');
    });

    test.it('writes the result to the order', function () {
        var order = { custom: {}, notes: [], addNote: function (a, b) { this.notes.push(b); } };
        decision.persist(order, decision.parse(RESPONSE), 'APPROVED', 'sess1');
        assert.deepEqual(order.custom, {
            kount360Status: 'APPROVED',
            kount360DeviceSessionId: 'sess1',
            kount360OrderId: 'DJNP9K75NJML5LCC',
            kount360Decision: 'APPROVE',
            kount360Omniscore: 22.9,
            kount360PolicyNames: 'Velocity, Geo'
        });
        assert.match(order.notes[0], /status=APPROVED decision=APPROVE omniscore=22.9 kountOrderId=DJNP9K75NJML5LCC device=none session=sess1/);
    });
});

test.describe('orderRequest', function () {
    var orderRequest = sfcc.load('scripts/kount360/orderRequest');

    test.it('builds a body that follows the Orders API v2 formats', function () {
        var body = orderRequest.build(mocks.order(), { authorized: true, deviceSessionId: 'abc-123_XYZ', channel: 'REFARCH' });
        assert.equal(body.merchantOrderId, '00000201');
        assert.equal(body.deviceSessionId, 'abc123XYZ', 'only letters and digits');
        assert.equal(body.channel, 'REFARCH');
        assert.equal(body.creationDateTime, '2026-12-09T18:00:00.000Z');
        assert.equal(body.userIp, '203.0.113.7');
        assert.deepEqual(body.account, { type: 'GUEST' });
    });

    test.it('sends prices as integers in cents', function () {
        var body = orderRequest.build(mocks.order(), { authorized: true });
        assert.equal(body.items[0].price, 29999, 'unit price of 599.98 / 2');
        assert.equal(body.transactions[0].orderTotal, 64397);
        assert.equal(body.transactions[0].tax.taxAmount, 3600);
        assert.equal(body.fulfillment[0].shipping.amount, 799);
    });

    test.it('maps card payments to CREDIT_CARD with bin, last4 and brand, without a payment token', function () {
        var payment = orderRequest.build(mocks.order(), { authorized: true }).transactions[0].payment;
        assert.deepEqual(payment, { type: 'CREDIT_CARD', bin: '411111', last4: '1111', cardBrand: 'visa' });
    });

    test.it('leaves out the BIN when SFCC returns a masked card number', function () {
        var pi = { paymentMethod: 'CREDIT_CARD', creditCardNumber: '************1111', creditCardNumberLastDigits: '1111', creditCardType: 'Master Card', paymentTransaction: null };
        assert.deepEqual(orderRequest.buildPayment(pi), { type: 'CREDIT_CARD', last4: '1111', cardBrand: 'mastercard' });
    });

    test.it('maps other SFCC payment methods to Kount types', function () {
        assert.equal(orderRequest.buildPayment({ paymentMethod: 'PayPal' }).type, 'PYPL');
        assert.equal(orderRequest.buildPayment({ paymentMethod: 'GIFT_CERTIFICATE' }).type, 'GIFT');
        assert.equal(orderRequest.buildPayment({ paymentMethod: 'DW_APPLE_PAY' }).type, 'APAY');
        assert.equal(orderRequest.buildPayment({ paymentMethod: 'SOMETHING_ELSE' }).type, 'NONE');
    });

    test.it('uses SHIPPED fulfilment and a shipping method enum', function () {
        var body = orderRequest.build(mocks.order({ shippingMethod: { ID: '002', displayName: '2-Day Express' } }), { authorized: true });
        assert.equal(body.fulfillment[0].type, 'SHIPPED');
        assert.equal(body.fulfillment[0].shipping.method, 'SECOND_DAY');
        assert.equal(body.fulfillment[0].merchantFulfillmentId, 'me1');
    });

    test.it('maps shipping method names', function () {
        assert.equal(orderRequest.shippingMethodType({ ID: 'x', displayName: 'Overnight' }), 'NEXT_DAY');
        assert.equal(orderRequest.shippingMethodType({ ID: 'sameday', displayName: '' }), 'SAME_DAY');
        assert.equal(orderRequest.shippingMethodType({ ID: 'x', displayName: 'Express' }), 'EXPRESS');
        assert.equal(orderRequest.shippingMethodType({ ID: 'x', displayName: 'Super Saver' }), 'STANDARD');
        assert.equal(orderRequest.shippingMethodType(null), 'STANDARD');
    });

    test.it('reports refused payments', function () {
        var txn = orderRequest.build(mocks.order(), { authorized: false }).transactions[0];
        assert.equal(txn.transactionStatus, 'REFUSED');
        assert.equal(txn.authorizationStatus.authResult, 'Declined');
    });

    test.it('describes registered customers', function () {
        var customer = { registered: true, profile: { customerNo: '00012', email: 'jane@example.com', creationDate: new Date('2025-01-02T03:04:05Z') } };
        var body = orderRequest.build(mocks.order({ customer: customer }), { authorized: true });
        assert.deepEqual(body.account, { id: '00012', type: 'REGISTERED', creationDateTime: '2025-01-02T03:04:05.000Z', username: 'jane@example.com' });
    });

    test.it('uses the currency\'s minor unit (JPY has none, BHD has three)', function () {
        function money(v, c) { return { available: true, currencyCode: c, getValue: function () { return v; } }; }
        var digits = { JPY: 0, BHD: 3, USD: 2 };
        var or = sfcc.load('scripts/kount360/orderRequest', {
            'dw/util/Currency': { getCurrency: function (c) { return { getDefaultFractionDigits: function () { return digits[c]; } }; } }
        });
        assert.equal(or.minorUnits(money(1500, 'JPY')), 1500);
        assert.equal(or.minorUnits(money(1.234, 'BHD')), 1234);
        assert.equal(or.minorUnits(money(19.99, 'USD')), 1999);
        assert.equal(or.minorUnits(money(59.97, 'USD'), 3), 1999, 'unit price from a line total');
    });

    test.it('removes empty optional fields', function () {
        assert.deepEqual(orderRequest.compact({ a: '', b: null, c: { d: '' }, e: [], f: 0, g: false, h: ['x', ''] }), { f: 0, g: false, h: ['x'] });
    });
});

test.describe('deviceSession', function () {
    test.beforeEach(function () { global.session = { privacy: {} }; });
    test.afterEach(function () { delete global.session; });

    test.it('creates an alphanumeric ID once per checkout and resets it', function () {
        var ds = sfcc.load('scripts/kount360/deviceSession', {
            'dw/util/UUIDUtils': { createUUID: function () { return 'ab-cd_ef0123456789012345678901234567890'; } }
        });
        var id = ds.getOrCreate();
        assert.match(id, /^[0-9A-Za-z]{1,32}$/);
        assert.equal(ds.getOrCreate(), id);
        assert.equal(ds.current(), id);
        ds.reset();
        assert.equal(ds.current(), '');
    });
});

test.describe('services', function () {
    test.it('masks credentials and tokens in service log messages', function () {
        var services = sfcc.load('scripts/kount360/services', {
            'dw/svc/LocalServiceRegistry': { createService: function () { return {}; } },
            '*/cartridge/scripts/kount360/config': {}
        });
        var masked = services.maskSecrets('Authorization: Basic MG9hMTk3enBr\n{"access_token":"eyJabc","expires_in":7200}');
        assert.ok(masked.indexOf('MG9hMTk3enBr') === -1);
        assert.ok(masked.indexOf('eyJabc') === -1);
        assert.ok(masked.indexOf('expires_in') !== -1);
    });
});

test.describe('logger', function () {
    var logger = sfcc.load('scripts/kount360/logger');

    test.it('writes one key=value line with version and site', function () {
        assert.equal(logger.line('x.y', { a: 1, b: 'two words', c: null }), 'event=x.y v=' + logger.VERSION + ' site=TestSite a=1 b="two words" c=-');
    });

    test.it('never writes secret-looking fields', function () {
        var l = logger.line('x', { apiKey: 'abc', token: 'def', webhookSignature: 'sig', keyCount: 3, queueKey: 'q1' });
        assert.ok(l.indexOf('abc') === -1 && l.indexOf('def') === -1 && l.indexOf('sig') === -1);
        assert.match(l, /apiKey=\*\*\*\* token=\*\*\*\* webhookSignature=\*\*\*\* keyCount=3 queueKey=q1/);
    });

    test.it('keeps a line on one line and truncates long values', function () {
        var l = logger.line('x', { msg: 'a\nb', big: new Array(3000).join('z') });
        assert.ok(l.indexOf('\n') === -1);
        assert.match(l, /\(truncated\)/);
    });

    test.it('version matches package.json', function () {
        assert.equal(logger.VERSION, require('../../package.json').version);
    });
});

test.describe('config', function () {
    function load(prefs) {
        return sfcc.load('scripts/kount360/config', {
            'dw/system/Site': {
                getCurrent: function () {
                    return { getID: function () { return 'RefArch'; }, getCustomPreferenceValue: function (id) { return prefs[id]; } };
                }
            }
        });
    }

    test.it('reports settings that stop the integration from working', function () {
        var problems = load({ kount360Enabled: true, kount360WebhooksEnabled: true }).problems();
        assert.equal(problems.length, 2);
        assert.match(problems[0], /kount360APIKey is empty/);
        assert.match(problems[1], /kount360WebhookPublicKey is empty/);
    });

    test.it('warns about payload logging in production', function () {
        var config = load({ kount360Enabled: true, kount360APIKey: 'k', kount360ClientId: '1', kount360Environment: { value: 'PRODUCTION' }, kount360LogPayloads: true });
        assert.deepEqual(config.problems(), ['kount360LogPayloads is on in PRODUCTION; order data (PII) is written to logs']);
    });

    test.it('summarises without secrets', function () {
        var s = load({ kount360Enabled: true, kount360APIKey: 'SECRET', kount360WebhookPublicKey: 'PUB' }).summary();
        assert.equal(s.apiKeySet, true);
        assert.equal(s.channel, 'REFARCH');
        assert.ok(JSON.stringify(s).indexOf('SECRET') === -1);
    });
});

test.describe('webhooks', function () {
    var store;
    var prefs;

    function load() {
        return sfcc.load('scripts/kount360/webhooks', {
            'dw/crypto/Signature': function () { this.verifySignature = function (sig) { return sig === 'good'; }; },
            'dw/util/StringUtils': { encodeBase64: function (s) { return s; } },
            'dw/util/UUIDUtils': { createUUID: function () { return 'uuid1'; } },
            'dw/object/CustomObjectMgr': {
                getCustomObject: function (type, key) { return store[key] || null; },
                createCustomObject: function (type, key) { store[key] = { custom: {} }; return store[key]; }
            },
            '*/cartridge/scripts/kount360/config': {
                getWebhookGracePeriod: function () { return 300; },
                getWebhookPublicKey: function () { return prefs.publicKey; }
            }
        });
    }

    test.beforeEach(function () { store = {}; prefs = { publicKey: 'PUB' }; });

    test.it('accepts timestamps inside the grace period only', function () {
        var webhooks = load();
        var now = Date.parse('2026-12-09T18:00:00Z');
        assert.equal(webhooks.isFresh('2026-12-09T17:58:00Z', 300, now), true);
        assert.equal(webhooks.isFresh('2026-12-09T17:50:00Z', 300, now), false);
        assert.equal(webhooks.isFresh('not a date', 300, now), false);
        assert.equal(webhooks.isFresh(null, 300, now), false);
    });

    test.it('gives a specific reason for each rejection', function () {
        var webhooks = load();
        var now = new Date().toISOString();
        assert.equal(webhooks.validate({ body: 'b' }).reason, 'missing-timestamp');
        assert.equal(webhooks.validate({ timestamp: '2000-01-01T00:00:00Z', signature: 'good', body: 'b' }).reason, 'expired-timestamp');
        assert.equal(webhooks.validate({ timestamp: now, body: 'b' }).reason, 'missing-signature');
        assert.equal(webhooks.validate({ timestamp: now, signature: 'bad', body: 'b' }).reason, 'bad-signature');
        assert.equal(webhooks.validate({ timestamp: now, signature: 'good', body: 'b' }).valid, true);
        prefs.publicKey = '';
        assert.equal(webhooks.validate({ timestamp: now, signature: 'good', body: 'b' }).reason, 'no-public-key');
    });

    test.it('queues by event id and reports a redelivered event as duplicate', function () {
        var webhooks = load();
        assert.deepEqual(webhooks.enqueue('{"id":"ev1"}', { id: 'ev1' }), { queued: true, duplicate: false, key: 'ev1' });
        assert.equal(store.ev1.custom.responseBody, '{"id":"ev1"}');
        assert.deepEqual(webhooks.enqueue('{"id":"ev1"}', { id: 'ev1' }), { queued: false, duplicate: true, key: 'ev1' });
        assert.equal(webhooks.enqueue('{}', {}).key, 'uuid1', 'events without an id get a UUID');
    });
});

test.describe('client', function () {
    var cache;
    var authResults;
    var orderResults;
    var orderCalls;

    function load(logPayloads) {
        return sfcc.load('scripts/kount360/client', {
            'dw/system/CacheMgr': {
                getCache: function () {
                    return {
                        get: function (k) { return cache[k]; },
                        put: function (k, v) { cache[k] = v; },
                        invalidate: function (k) { delete cache[k]; }
                    };
                }
            },
            'dw/crypto/MessageDigest': Object.assign(function () { this.digestBytes = function () { return 'x'; }; }, { DIGEST_SHA_256: 'SHA-256' }),
            'dw/crypto/Encoding': { toHex: function () { return '0123456789abcdef0123'; } },
            'dw/util/Bytes': function () {},
            '*/cartridge/scripts/kount360/config': {
                getApiKey: function () { return 'k'; },
                getEnvironment: function () { return 'SANDBOX'; },
                isLogPayloads: function () { return !!logPayloads; }
            },
            '*/cartridge/scripts/kount360/services': {
                authService: { call: function () { return authResults.shift(); } },
                ordersService: { call: function (args) { orderCalls.push(args); return orderResults.shift(); } }
            }
        });
    }

    var BODY = { merchantOrderId: '1', items: [{}], transactions: [{ payment: { type: 'CREDIT_CARD' }, orderTotal: 100, currency: 'USD' }] };

    test.beforeEach(function () {
        cache = {};
        orderCalls = [];
        authResults = [{ ok: true, object: { access_token: 'T1', expires_in: 3600 } }, { ok: true, object: { access_token: 'T2', expires_in: 3600 } }];
        orderResults = [{ ok: true, object: { order: {} } }];
    });

    test.it('caches the token and logs the call without personal data', function () {
        var client = load();
        assert.equal(client.sendOrder(BODY, { riskInquiry: true }).ok, true);
        orderResults.push({ ok: true, object: {} });
        client.sendOrder(BODY, { riskInquiry: true });
        assert.equal(authResults.length, 1, 'token requested once');
        assert.equal(orderCalls[0].token, 'T1');
        assert.match(sfcc.logged('orders.request')[0].line, /merchantOrderId=1 .*paymentType=CREDIT_CARD orderTotal=100/);
        assert.equal(sfcc.logged('orders.request-body').length, 0);
    });

    test.it('retries once with a new token after a 401', function () {
        orderResults = [{ ok: false, error: 401, status: 'ERROR' }, { ok: true, object: {} }];
        var result = load().sendOrder(BODY, {});
        assert.equal(result.ok, true);
        assert.deepEqual(orderCalls.map(function (c) { return c.token; }), ['T1', 'T2']);
        assert.equal(sfcc.logged('orders.unauthorized-retry').length, 1);
    });

    test.it('returns an error and logs details when the token call fails', function () {
        authResults = [{ ok: false, error: 401, status: 'ERROR', errorMessage: 'invalid_client' }];
        var result = load().sendOrder(BODY, {});
        assert.equal(result.error, 'NO_TOKEN');
        assert.match(sfcc.logged('token.failed')[0].line, /http=401 .*hint="check kount360APIKey and kount360Environment"/);
    });

    test.it('returns an error for a failed orders call', function () {
        orderResults = [{ ok: false, error: 500, status: 'ERROR', errorMessage: 'boom' }];
        var result = load().sendOrder(BODY, {});
        assert.equal(result.ok, false);
        assert.equal(result.httpStatus, 500);
        assert.equal(sfcc.logged('orders.failed')[0].level, 'error');
    });

    test.it('masks names, phone numbers and card data in logged bodies', function () {
        var masked = load().maskPayload({ merchantOrderId: '1', userIp: '1.2.3.4', transactions: [{ payment: { bin: '411111', last4: '1111' }, billedPerson: { name: { first: 'Jane', family: 'Doe' }, emailAddress: 'j@x.com', phoneNumber: '555', address: { city: 'Boise' } } }] });
        var t = masked.transactions[0];
        assert.deepEqual(t.payment, { bin: '****', last4: '****' });
        assert.deepEqual(t.billedPerson.name, { first: '****', family: '****' });
        assert.equal(t.billedPerson.phoneNumber, '****');
        assert.equal(t.billedPerson.emailAddress, 'j@x.com');
        assert.equal(t.billedPerson.address.city, 'Boise');
        assert.equal(masked.userIp, '1.2.3.4');
    });

    test.it('logs bodies only when kount360LogPayloads is on', function () {
        load(true).sendOrder(BODY, {});
        assert.equal(sfcc.logged('orders.request-body').length, 1);
        assert.equal(sfcc.logged('orders.response-body').length, 1);
    });
});

test.describe('checkoutHelpers extension (export hold)', function () {
    var exportSet;
    var prefs;

    function load(baseResult) {
        return sfcc.load('scripts/checkout/checkoutHelpers', {
            superModule: { placeOrder: function () { return baseResult; }, sendConfirmationEmail: 'base-fn' },
            'dw/order/Order': { EXPORT_STATUS_NOTEXPORTED: 0 },
            '*/cartridge/scripts/kount360/config': {
                isEnabled: function () { return prefs.enabled; },
                isHoldExportOnReview: function () { return prefs.hold; }
            }
        });
    }

    function order() {
        return { orderNo: '1', custom: { kount360Status: 'REVIEW' }, setExportStatus: function (v) { exportSet.push(v); } };
    }

    test.beforeEach(function () { exportSet = []; prefs = { enabled: true, hold: true }; });

    test.it('keeps every other SFRA helper', function () {
        assert.equal(load({ error: false }).sendConfirmationEmail, 'base-fn');
    });

    test.it('holds export for flagged orders only', function () {
        var helpers = load({ error: false });
        helpers.placeOrder(order(), { status: 'flag' });
        assert.deepEqual(exportSet, [0]);
        assert.equal(sfcc.logged('checkout.export-held').length, 1);
        helpers.placeOrder(order(), { status: 'success' });
        assert.deepEqual(exportSet, [0]);
    });

    test.it('does nothing when placing failed, the setting is off, or Kount is off', function () {
        load({ error: true }).placeOrder(order(), { status: 'flag' });
        prefs.hold = false;
        load({ error: false }).placeOrder(order(), { status: 'flag' });
        prefs.hold = true;
        prefs.enabled = false;
        load({ error: false }).placeOrder(order(), { status: 'flag' });
        assert.deepEqual(exportSet, []);
    });
});

test.describe('resources', function () {
    test.it('defines the shopper message for Error-ErrorCode?err=kount360', function () {
        var text = require('fs').readFileSync(sfcc.CARTRIDGE + '/cartridge/templates/resources/error.properties', 'utf8');
        assert.match(text, /^message\.error\.kount360=.+/m);
    });
});
