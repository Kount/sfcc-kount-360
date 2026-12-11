'use strict';

/**
 * Small stand-ins for SFCC API objects used by the int_kount360 tests.
 */

function collection(items) {
    var list = items || [];
    return {
        length: list.length,
        iterator: function () {
            var i = 0;
            return {
                hasNext: function () { return i < list.length; },
                next: function () { i += 1; return list[i - 1]; }
            };
        },
        toArray: function () { return list.slice(); }
    };
}

function money(value) {
    return {
        available: value !== null && value !== undefined,
        getValue: function () { return value; }
    };
}

function address(overrides) {
    var base = {
        firstName: 'Jane',
        lastName: 'Doe',
        salutation: '',
        suffix: null,
        address1: '1 Main St',
        address2: '',
        city: 'Boise',
        stateCode: 'ID',
        postalCode: '83702',
        countryCode: { value: 'US' },
        phone: '2085551234'
    };
    Object.keys(overrides || {}).forEach(function (k) { base[k] = overrides[k]; });
    return base;
}

function order(overrides) {
    var o = overrides || {};
    var pli = {
        productID: '25686395M',
        productName: 'Wool Suit',
        lineItemText: 'Wool Suit',
        quantityValue: 2,
        getPrice: function () { return money(599.98); },
        product: { primaryCategory: { ID: 'mens-suits' }, brand: 'Acme', UPC: null }
    };
    var plis = collection([pli]);
    var shipment = {
        ID: 'me-1',
        custom: {},
        shippingAddress: address(),
        shippingMethod: o.shippingMethod || { ID: '001', displayName: 'Ground' },
        getProductLineItems: function () { return plis; },
        getAdjustedShippingTotalPrice: function () { return money(7.99); }
    };
    var pi = o.paymentInstrument || {
        paymentMethod: 'CREDIT_CARD',
        creditCardNumber: '4111111111111111',
        creditCardNumberLastDigits: '1111',
        creditCardType: 'Visa',
        paymentTransaction: { transactionID: 'tx-001', paymentProcessor: { ID: 'BASIC_CREDIT' } }
    };
    return {
        orderNo: o.orderNo || '00000201',
        creationDate: new Date('2026-12-09T18:00:00Z'),
        remoteHost: '203.0.113.7',
        customerEmail: 'jane@example.com',
        currencyCode: 'USD',
        customer: o.customer || { registered: false, profile: null },
        billingAddress: address(),
        custom: {},
        notes: [],
        addNote: function (subject, text) { this.notes.push(subject + ': ' + text); },
        getProductLineItems: function () { return plis; },
        getShipments: function () { return collection([shipment]); },
        getPaymentInstruments: function () { return collection([pi]); },
        getAdjustedMerchandizeTotalPrice: function () { return money(599.98); },
        getTotalGrossPrice: function () { return money(643.97); },
        getTotalTax: function () { return money(36.00); }
    };
}

module.exports = {
    collection: collection,
    money: money,
    address: address,
    order: order
};
