/**
 * Admin email portal audience guard (wl-fix D30 / RBR-10). Wired in
 * routes/adminRoutes.js around the email-portal handlers, so the rule holds
 * server side whatever list the browser posts:
 *
 *   GET  /email-portal/subscribers  drops white-label clients from the list
 *        and reports excludedWhiteLabelClients (?includeWhiteLabelClients=true
 *        keeps them).
 *   POST /email-portal/send         recomputes the recipients the same way
 *        (body.includeWhiteLabelClients === true keeps them) and adds
 *        excludedWhiteLabelClients to the summary.
 *
 * Fails closed: if the audience cannot be checked, nothing is listed or sent.
 */

const platformAudience = require('../services/platformAudience');

function subscribersAudience(req, res, next) {
  if (String(req.query?.includeWhiteLabelClients) === 'true') return next();
  const json = res.json.bind(res);
  res.json = (body) => {
    if (!body || !Array.isArray(body.subscribers) || res.statusCode >= 400) return json(body);
    platformAudience.filterEmails(body.subscribers.map((s) => s.email))
      .then(({ excluded }) => {
        const drop = new Set(excluded.map((e) => e.trim().toLowerCase()));
        const subscribers = body.subscribers.filter((s) => !drop.has(String(s.email || '').trim().toLowerCase()));
        json({ ...body, subscribers, total: subscribers.length, excludedWhiteLabelClients: body.subscribers.length - subscribers.length });
      })
      .catch((err) => {
        console.error('[emailPortal] audience check failed:', err.message);
        res.status(500);
        json({ error: 'Could not check the audience. Try again.' });
      });
    return res;
  };
  return next();
}

async function bulkSendAudience(req, res, next) {
  const recipients = req.body?.recipients;
  if (!Array.isArray(recipients) || !recipients.length || req.body?.includeWhiteLabelClients === true) return next();
  try {
    const { kept, excluded } = await platformAudience.filterEmails(recipients);
    if (!kept.length) {
      return res.status(400).json({
        error: 'Every recipient is a client of a white-label agency. Choose to include them to send.',
        code: 'AUDIENCE_EMPTY',
        excludedWhiteLabelClients: excluded.length,
      });
    }
    req.body.recipients = kept;
    if (excluded.length) {
      const json = res.json.bind(res);
      res.json = (body) => json(body && body.summary
        ? { ...body, summary: { ...body.summary, excludedWhiteLabelClients: excluded.length } }
        : body);
    }
    return next();
  } catch (err) {
    console.error('[emailPortal] audience check failed:', err.message);
    return res.status(503).json({ error: 'Could not check the audience. Nothing was sent. Try again.' });
  }
}

module.exports = { subscribersAudience, bulkSendAudience };
