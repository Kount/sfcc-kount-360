'use strict';

/**
 * Webhook endpoint for Kount 360. Same route name as int_kount_360_sfra
 * (Kount360-Webhook) so the Kount 360 webhook setup and docs stay the same:
 * https://{host}/on/demandware.store/Sites-{siteId}-Site/{locale}/Kount360-Webhook
 *
 * The request is only validated and queued here; the job
 * Kount360PF-ProcessWebhookQueue-{siteId} applies it to the order.
 */

var server = require('server');

server.post('Webhook', function (req, res, next) {
    var config = require('*/cartridge/scripts/kount360/config');
    var webhooks = require('*/cartridge/scripts/kount360/webhooks');
    var logger = require('*/cartridge/scripts/kount360/logger');
    var log = logger.get('webhook');
    var started = Date.now();
    var body = req.body || '';
    var event = {};
    try { event = JSON.parse(body) || {}; } catch (e) { event = {}; }

    var fields = {
        eventId: event.id,
        eventType: event.eventType,
        merchantOrderId: event.merchantOrderId,
        kountOrderId: event.kountOrderId || event.orderId,
        oldValue: event.oldValue,
        newValue: event.newValue,
        fields: event.fields ? event.fields.map(function (f) { return f && f.name + ':' + f.oldValue + '->' + f.newValue; }).join(',') : null,
        eventDate: event.eventDate || event.eventDateTime,
        bytes: body.length,
        remoteIp: req.remoteAddress
    };

    if (!config.isWebhooksEnabled()) {
        fields.reason = 'kount360WebhooksEnabled is off';
        log.info('webhook.ignored', fields);
        res.json({ success: true });
        return next();
    }

    var check = webhooks.validate({
        timestamp: req.httpHeaders.get('x-event-timestamp'),
        signature: req.httpHeaders.get('x-event-signature'),
        body: body
    });

    if (!check.valid) {
        fields.reason = check.reason;
        fields.detail = check.error;
        fields.timestampHeader = req.httpHeaders.get('x-event-timestamp');
        log.warn('webhook.rejected', fields);
        res.setStatusCode(403);
        res.json({ error: true });
        return next();
    }

    if (!event.eventType) {
        fields.reason = 'body is not a JSON event';
        log.warn('webhook.unparseable', fields);
    }

    try {
        var queued = webhooks.enqueue(body, event);
        fields.queueKey = queued.key;
        fields.ms = Date.now() - started;
        if (queued.duplicate) {
            log.info('webhook.duplicate', fields);
        } else {
            log.info('webhook.queued', fields);
        }
    } catch (e) {
        var err = logger.errorFields(e);
        Object.keys(err).forEach(function (k) { fields[k] = err[k]; });
        log.error('webhook.queue-failed', fields);
        res.setStatusCode(500);
        res.json({ error: true });
        return next();
    }

    res.json({ success: true });
    return next();
});

module.exports = server.exports();
