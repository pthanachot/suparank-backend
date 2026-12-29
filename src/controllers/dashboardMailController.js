/**
 * The regular e-mail of a client dashboard, signed in (clientDashboardRoutes,
 * the same people who may share the dashboard). The work is in
 * services/dashboards/mail.
 */

const settings = require('../services/dashboards/mail/settings');
const { handle, audit, bodyOf, userOf } = require('./clientDashboardController');

const idOf = (req) => req.params.dashboardId;

const get = handle('mail', async (req, res) => {
  res.json({ mail: await settings.read(req.workspace, idOf(req), new Date()) });
});

const save = handle('mail save', async (req, res) => {
  const { state, changed } = await settings.save(req.workspace, idOf(req), bodyOf(req), userOf(req), new Date());
  audit(req, 'mail_changed', idOf(req), changed);
  res.json({ mail: state });
});

const addPerson = handle('mail add person', async (req, res) => {
  const state = await settings.addPerson(req.workspace, idOf(req), bodyOf(req), userOf(req), new Date());
  // Never who: the history of the organization keeps no address of a client.
  audit(req, 'mail_person_added', idOf(req), { people: state.people.length });
  res.status(201).json({ mail: state });
});

const removePerson = handle('mail remove person', async (req, res) => {
  const state = await settings.removePerson(req.workspace, idOf(req), req.params.personId, new Date());
  audit(req, 'mail_person_removed', idOf(req), { people: state.people.length });
  res.json({ mail: state });
});

const preview = handle('mail preview', async (req, res) => {
  res.set('Cache-Control', 'no-store');
  res.json({ preview: await settings.preview(req.workspace, idOf(req), bodyOf(req).every, new Date()) });
});

const sendTest = handle('mail test', async (req, res) => {
  const answer = await settings.sendTest(req.workspace, idOf(req), bodyOf(req).every, userOf(req), new Date());
  audit(req, 'mail_test_sent', idOf(req));
  res.json(answer);
});

module.exports = { get, save, addPerson, removePerson, preview, sendTest };
