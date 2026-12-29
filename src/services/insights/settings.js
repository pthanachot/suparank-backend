'use strict';

const billingPolicy = require('../../config/billingPolicy');

/** Read on every use, so a change of the variable needs no new code. */

/** USAGE_TRACKING=off stops the counters, /api/track and the jobs. The admin pages keep reading. */
const trackingOn = () => !/^(off|false|0)$/i.test(String(process.env.USAGE_TRACKING || '').trim());

/** For tests only: count payments made with a Stripe test key. Never in production. */
const countTestPayments = () => process.env.INSIGHTS_COUNT_TEST_PAYMENTS === 'on' && process.env.NODE_ENV !== 'production';

/** False while the steps checkout, paid and kept have to stay at 0. */
const paymentsLive = () => billingPolicy.stripeLive() || countTestPayments();

module.exports = { trackingOn, countTestPayments, paymentsLive };
