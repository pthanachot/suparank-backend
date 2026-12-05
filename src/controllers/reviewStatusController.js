'use strict';

/**
 * QA R11 C1: GET /api/workspace/:workspaceNumber/content/:contentNumber/review-status
 *
 * Whether Content Audit and Writing Quality can run right now, so the panels
 * turn Run off on load instead of failing on every click. Reads this
 * process's memory of a refused backend key and the cached verdict of the
 * free key check (services/reviewAvailability): no model call, no credit, no
 * database read. content:read, like the panels.
 */

const reviewAvailability = require('../services/reviewAvailability');

function makeGetReviewStatus(availability = reviewAvailability) {
  return function getReviewStatus(_req, res) {
    res.set('Cache-Control', 'no-store');
    res.json(availability.status());
  };
}

module.exports = { getReviewStatus: makeGetReviewStatus(), makeGetReviewStatus };
