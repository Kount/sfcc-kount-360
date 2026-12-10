'use strict';

/**
 * Job step custom.Kount360PF.ProcessWebhookQueue: applies queued webhook
 * events in creation order and deletes them.
 *
 * A record that throws is kept, its attempt count and last error are stored
 * on it, and it is retried on the next run. After MaxAttempts failures it is
 * left in the queue but skipped, and logged as an error so it can be looked at
 * in Business Manager (Custom Objects > Kount360WebhookQueue).
 *
 * Note: no return or break inside the while loop. The SFCC script engine
 * failed to compile a module with that pattern ("Stack underflow").
 */

var CustomObjectMgr = require('dw/object/CustomObjectMgr');
var Transaction = require('dw/system/Transaction');
var Status = require('dw/system/Status');
var logger = require('*/cartridge/scripts/kount360/logger');
var log = logger.get('job');

var DEFAULT_MAX_ATTEMPTS = 10;

/**
 * @param {Object} parameters - job step parameters {MaxAttempts}
 * @returns {dw.system.Status} job status
 */
function execute(parameters) {
    var events = require('*/cartridge/scripts/kount360/events');
    var maxAttempts = Number(parameters && parameters.MaxAttempts) || DEFAULT_MAX_ATTEMPTS;
    var started = Date.now();
    var records = CustomObjectMgr.queryCustomObjects('Kount360WebhookQueue', null, 'creationDate asc', null);
    var counts = { total: records.count, applied: 0, duplicate: 0, stale: 0, unknownOrder: 0, unknownStatus: 0, ignored: 0, failed: 0, parked: 0 };
    var KEYS = { applied: 'applied', duplicate: 'duplicate', stale: 'stale', 'unknown-order': 'unknownOrder', 'unknown-status': 'unknownStatus', ignored: 'ignored' };

    log.info('job.start', { queued: counts.total, maxAttempts: maxAttempts });

    try {
        while (records.hasNext()) {
            var record = records.next();
            var key = record.custom.ID;
            var attempts = Number(record.custom.attempts) || 0;
            var ageSec = Math.round((Date.now() - record.creationDate.getTime()) / 1000);

            if (attempts >= maxAttempts) {
                counts.parked += 1;
                log.error('job.record-parked', { queueKey: key, attempts: attempts, ageSec: ageSec, lastError: record.custom.lastError, hint: 'fix the cause, then delete the record or reset attempts in Business Manager' });
            } else {
                try {
                    var event = JSON.parse(record.custom.responseBody);
                    var result = events.processEvent(event);
                    counts[KEYS[result] || 'ignored'] += 1;
                    log.debug('job.record-done', { queueKey: key, result: result, ageSec: ageSec, attempts: attempts + 1 });
                    Transaction.wrap(function () { CustomObjectMgr.remove(record); }); // eslint-disable-line no-loop-func
                } catch (e) {
                    counts.failed += 1;
                    var fields = logger.errorFields(e);
                    fields.queueKey = key;
                    fields.attempts = attempts + 1;
                    fields.ageSec = ageSec;
                    log.error('job.record-failed', fields);
                    Transaction.wrap(function () { // eslint-disable-line no-loop-func
                        record.custom.attempts = attempts + 1;
                        record.custom.lastError = String(e && e.message ? e.message : e).substring(0, 1000);
                    });
                }
            }
        }
    } finally {
        records.close();
    }

    counts.ms = Date.now() - started;
    if (counts.failed || counts.parked) {
        log.warn('job.done', counts);
        return new Status(Status.OK, 'PARTIAL', 'failed=' + counts.failed + ' parked=' + counts.parked);
    }
    log.info('job.done', counts);
    return new Status(Status.OK);
}

module.exports = {
    execute: execute
};
