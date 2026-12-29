const mongoose = require('mongoose');

/**
 * Counters with an end for client links: wrong passwords, and new questions to
 * Google (services/dashboards/limits.js is the only writer). In the database,
 * so every process and every restart counts together.
 *
 * _id is a hash of what is counted and of its time slot. Nothing here says
 * which link or which visitor it was: no token, no IP address.
 */
const dashboardCounterSchema = new mongoose.Schema(
  {
    _id: { type: String, required: true },
    n: { type: Number, required: true, default: 0 },
    expiresAt: { type: Date, required: true },
  },
  { versionKey: false }
);

dashboardCounterSchema.index({ expiresAt: 1 }, { expireAfterSeconds: 0 });

module.exports = mongoose.models.DashboardCounter || mongoose.model('DashboardCounter', dashboardCounterSchema);
