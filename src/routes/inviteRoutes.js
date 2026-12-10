const express = require('express');
const router = express.Router();
const inviteController = require('../controllers/inviteController');
const { authenticateToken } = require('../middleware/auth');
const denyImpersonation = require('../middleware/denyImpersonation');

// ISO-19: a malformed id is a 400, not a CastError 500.
router.param('inviteId', (req, res, next, value) => {
  if (!/^[a-f0-9]{24}$/i.test(String(value))) {
    return res.status(400).json({ error: 'Invalid inviteId' });
  }
  return next();
});

// Public — the accept page must show org/email before login (token is the auth)
router.get('/lookup', inviteController.lookupInvite);

// Logged-in users accepting an invite
router.post('/accept', authenticateToken, denyImpersonation, inviteController.acceptInvite);

// D17: pending invites sent to the logged-in user's email (in-app banner).
// Accepting or declining is consent, so an impersonation session cannot do it.
router.get('/mine', authenticateToken, inviteController.listMyInvites);
router.post('/mine/:inviteId/accept', authenticateToken, denyImpersonation, inviteController.acceptMyInvite);
router.post('/mine/:inviteId/decline', authenticateToken, denyImpersonation, inviteController.declineMyInvite);

module.exports = router;
