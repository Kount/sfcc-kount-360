'use strict';

/**
 * Builds a Kount 360 Payments Fraud v2 Orders API request from an SFCC order.
 * Field formats follow the Payments Fraud v2.0 Integration Guide:
 * - merchantOrderId and deviceSessionId: ^[0-9A-Za-z]*$
 * - money: integer, lowest currency unit
 * - dates: RFC3339
 * - payment.type, fulfillment.type, shipping.method, cardBrand: enums
 * Empty optional fields are removed instead of sent as "".
 */

var PAYMENT_TYPES = {
    CREDIT_CARD: 'CREDIT_CARD',
    PayPal: 'PYPL',
    PAYPAL: 'PYPL',
    GIFT_CERTIFICATE: 'GIFT',
    DW_APPLE_PAY: 'APAY',
    DW_GOOGLE_PAY: 'GOOG'
};

var CARD_BRANDS = {
    visa: 'visa',
    mastercard: 'mastercard',
    'master card': 'mastercard',
    amex: 'americanexpress',
    'american express': 'americanexpress',
    americanexpress: 'americanexpress',
    discover: 'discover'
};

/**
 * @param {string} value - any string
 * @returns {string} letters and digits only
 */
function alnum(value) {
    return String(value || '').replace(/[^0-9A-Za-z]/g, '');
}

/**
 * Lowest-unit factor for a currency: 100 for USD/EUR, 1 for JPY/KRW, 1000 for
 * BHD/KWD. Falls back to 100 when the currency is unknown.
 * @param {string} currencyCode - ISO 4217 code
 * @returns {number} factor
 */
function unitFactor(currencyCode) {
    var digits = 2;
    try {
        var currency = currencyCode ? require('dw/util/Currency').getCurrency(currencyCode) : null;
        if (currency && currency.getDefaultFractionDigits() >= 0) {
            digits = currency.getDefaultFractionDigits();
        }
    } catch (e) {
        digits = 2;
    }
    return Math.pow(10, digits);
}

/**
 * @param {dw.value.Money} money - money value
 * @param {number} divisor - divide by this (unit price from a line total); default 1
 * @returns {number|null} integer amount in the lowest currency unit
 */
function minorUnits(money, divisor) {
    if (!money || !money.available) {
        return null;
    }
    return Math.round((money.getValue() * unitFactor(money.currencyCode)) / (divisor || 1));
}

/**
 * @param {Date} date - date
 * @returns {string|null} RFC3339 timestamp
 */
function rfc3339(date) {
    return date ? new Date(date.getTime()).toISOString() : null;
}

/**
 * Remove null, undefined and empty strings, and objects or arrays left empty.
 * @param {*} value - value to clean
 * @returns {*} cleaned value, or undefined when nothing is left
 */
function compact(value) {
    if (value === null || value === undefined || value === '') {
        return undefined;
    }
    if (Array.isArray(value)) {
        var arr = value.map(compact).filter(function (v) { return v !== undefined; });
        return arr.length ? arr : undefined;
    }
    if (typeof value === 'object') {
        var out = {};
        Object.keys(value).forEach(function (key) {
            var v = compact(value[key]);
            if (v !== undefined) {
                out[key] = v;
            }
        });
        return Object.keys(out).length ? out : undefined;
    }
    return value;
}

/**
 * @param {dw.order.OrderAddress} address - SFCC address
 * @returns {Object} Orders API address
 */
function mapAddress(address) {
    if (!address) {
        return null;
    }
    return {
        line1: address.address1,
        line2: address.address2,
        city: address.city,
        region: address.stateCode,
        postalCode: address.postalCode,
        countryCode: address.countryCode && address.countryCode.value
    };
}

/**
 * @param {dw.order.OrderAddress} address - SFCC address
 * @param {string} email - customer email
 * @returns {Object} Orders API person
 */
function mapPerson(address, email) {
    if (!address) {
        return { emailAddress: email };
    }
    return {
        name: {
            first: address.firstName,
            family: address.lastName,
            prefix: address.salutation,
            suffix: address.suffix
        },
        emailAddress: email,
        phoneNumber: address.phone,
        address: mapAddress(address)
    };
}

/**
 * Map an SFCC shipping method to the Orders API enum using its ID and name.
 * @param {dw.order.ShippingMethod} method - shipping method
 * @returns {string} STANDARD, EXPRESS, SAME_DAY, NEXT_DAY or SECOND_DAY
 */
function shippingMethodType(method) {
    if (!method) {
        return 'STANDARD';
    }
    var text = (String(method.ID || '') + ' ' + String(method.displayName || '')).toLowerCase();
    if (/same.?day/.test(text)) { return 'SAME_DAY'; }
    if (/overnight|next.?day/.test(text)) { return 'NEXT_DAY'; }
    if (/2.?day|two.?day|second/.test(text)) { return 'SECOND_DAY'; }
    if (/express/.test(text)) { return 'EXPRESS'; }
    return 'STANDARD';
}

/**
 * @param {dw.order.Order} order - order
 * @returns {Object} account
 */
function buildAccount(order) {
    var customer = order.customer;
    var profile = customer && customer.registered ? customer.profile : null;
    if (!profile) {
        return { type: 'GUEST' };
    }
    return {
        id: profile.customerNo,
        type: 'REGISTERED',
        creationDateTime: rfc3339(profile.creationDate),
        username: profile.email
    };
}

/**
 * @param {dw.order.Order} order - order
 * @returns {Array} items
 */
function buildItems(order) {
    var items = [];
    var it = order.getProductLineItems().iterator();
    while (it.hasNext()) {
        var pli = it.next();
        var qty = pli.quantityValue || 1;
        var product = pli.product;
        var price = pli.getPrice();
        items.push({
            id: pli.productID,
            sku: pli.productID,
            name: pli.productName,
            description: pli.lineItemText,
            quantity: qty,
            price: minorUnits(price, qty),
            category: product && product.primaryCategory ? product.primaryCategory.ID : null,
            brand: product ? product.brand : null,
            upc: product ? product.UPC : null
        });
    }
    return items;
}

/**
 * @param {dw.order.Order} order - order
 * @returns {Array} fulfillment entries
 */
function buildFulfillment(order) {
    var result = [];
    var it = order.getShipments().iterator();
    while (it.hasNext()) {
        var shipment = it.next();
        var storeId = shipment.custom && shipment.custom.fromStoreId;
        var entry = {
            merchantFulfillmentId: alnum(shipment.ID),
            type: storeId ? 'STORE_PICK_UP' : 'SHIPPED',
            items: shipment.getProductLineItems().toArray().map(function (pli) {
                return { id: pli.productID, quantity: pli.quantityValue || 1 };
            }),
            recipientPerson: mapPerson(shipment.shippingAddress, order.customerEmail)
        };
        if (storeId) {
            entry.store = { id: storeId };
        } else {
            entry.shipping = {
                method: shippingMethodType(shipment.shippingMethod),
                amount: minorUnits(shipment.getAdjustedShippingTotalPrice())
            };
        }
        result.push(entry);
    }
    return result;
}

/**
 * Payment details for one instrument. Raw card numbers are only readable in
 * the request that placed the order; afterwards SFCC returns a masked value,
 * in which case BIN is left out.
 * @param {dw.order.OrderPaymentInstrument} pi - payment instrument
 * @returns {Object} Orders API payment object
 */
function buildPayment(pi) {
    var method = pi.paymentMethod;
    var payment = { type: PAYMENT_TYPES[method] || 'NONE' };
    if (method === 'CREDIT_CARD') {
        var number = String(pi.creditCardNumber || '');
        if (/^\d{12,19}$/.test(number)) {
            payment.bin = number.substring(0, 6);
        }
        var last4 = String(pi.creditCardNumberLastDigits || '');
        payment.last4 = /^\d{4}$/.test(last4) ? last4 : null;
        payment.cardBrand = CARD_BRANDS[String(pi.creditCardType || '').toLowerCase()] || null;
        // paymentToken must be a 64-char KHASH built with a Kount-supplied salt.
        // Left out until Kount confirms the algorithm for SFCC merchants (see PLAN.md open question 3).
    }
    return payment;
}

/**
 * @param {dw.order.Order} order - order
 * @param {boolean} authorized - whether the payment authorization succeeded
 * @returns {Array} transactions
 */
function buildTransactions(order, authorized) {
    var result = [];
    var it = order.getPaymentInstruments().iterator();
    while (it.hasNext()) {
        var pi = it.next();
        var txn = pi.paymentTransaction;
        var processor = txn && txn.paymentProcessor;
        result.push({
            merchantTransactionId: txn ? alnum(txn.transactionID) : null,
            processor: processor ? processor.ID : null,
            payment: buildPayment(pi),
            subtotal: minorUnits(order.getAdjustedMerchandizeTotalPrice()),
            orderTotal: minorUnits(order.getTotalGrossPrice()),
            currency: order.currencyCode,
            tax: {
                isTaxable: order.getTotalTax() && order.getTotalTax().available ? order.getTotalTax().getValue() > 0 : null,
                taxAmount: minorUnits(order.getTotalTax())
            },
            billedPerson: mapPerson(order.billingAddress, order.customerEmail),
            transactionStatus: authorized ? 'AUTHORIZED' : 'REFUSED',
            authorizationStatus: {
                authResult: authorized ? 'Approved' : 'Declined',
                dateTime: rfc3339(order.creationDate)
            },
            items: order.getProductLineItems().toArray().map(function (pli) {
                return { id: pli.productID, quantity: pli.quantityValue || 1 };
            })
        });
    }
    return result;
}

/**
 * @param {dw.order.Order} order - SFCC order
 * @param {{authorized: boolean, deviceSessionId: string, channel: string}} context - checkout context
 * @returns {Object} Orders API request body
 */
function build(order, context) {
    var ctx = context || {};
    var body = {
        merchantOrderId: alnum(order.orderNo),
        channel: ctx.channel,
        deviceSessionId: alnum(ctx.deviceSessionId),
        creationDateTime: rfc3339(order.creationDate),
        userIp: order.remoteHost,
        account: buildAccount(order),
        items: buildItems(order),
        fulfillment: buildFulfillment(order),
        transactions: buildTransactions(order, ctx.authorized !== false)
    };
    return compact(body) || {};
}

module.exports = {
    build: build,
    compact: compact,
    shippingMethodType: shippingMethodType,
    minorUnits: minorUnits,
    buildPayment: buildPayment
};
