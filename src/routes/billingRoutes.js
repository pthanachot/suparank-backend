const express = require('express');
const router = express.Router();
const billingController = require('../controllers/billingController');
const { authenticateToken } = require('../middleware/auth');
const { requireFeature: rf } = require('../middleware/permissions');

// Public (no auth) — prices are not secret
router.get('/prices', billingController.getPrices);

// All other billing routes require authentication + feature flag
router.use(authenticateToken);

router.get('/subscription', rf('billing'), billingController.getSubscription);
// D18d: the owner dismissed the one-time "Billing contact changed" notice.
router.post('/billing-contact-notice/seen', rf('billing'), billingController.markBillingContactNoticeSeen);
router.post('/checkout', rf('billing'), billingController.createCheckoutSession);
router.post('/customer-portal', rf('billing'), billingController.createCustomerPortal);
router.post('/revoke-schedule', rf('billing'), billingController.revokeScheduledChange);
router.post('/cancel', rf('billing'), billingController.cancelSubscription);
// BIL-19: what the Free plan locks when the subscription ends (read-only).
router.get('/cancel-preview', rf('billing'), billingController.getCancelPreview);
router.post('/reactivate', rf('billing'), billingController.reactivateSubscription);
router.get('/invoices', rf('billing'), billingController.getInvoices);
router.post('/extra-seats', rf('billing'), billingController.updateExtraSeats);
// Launch pricing (px/SPEC.md K6): extra client workspaces (Agency), in-app plan
// change (multi-item subscriptions), ending a trial early, refund preview.
router.post('/extra-clients', rf('billing'), billingController.updateExtraClients);
router.post('/change-plan', rf('billing'), billingController.changePlan);
router.post('/end-trial', rf('billing'), billingController.endTrial);
router.get('/refund-preview', rf('billing'), billingController.getRefundPreview);

// Credit top-up packs (one-time purchases → non-expiring general credits)
router.get('/credit-packs', billingController.getCreditPacks);
router.post('/credit-packs/checkout', rf('billing'), billingController.createCreditPackCheckout);

// Phase 7: top-up REQUEST (Admin/Editor → notifies Owner). NO rf('billing')
// here: that flag is owner-scoped (allowedRoles:['owner'] → "owns ≥1 org"), but
// this route is deliberately for NON-owner members, who in the agency/invite
// flow may own no org and would be wrongly 403'd. authenticateToken (above)
// covers auth; requestTopup itself enforces the real, target-org-scoped rule
// (active admin/editor, not the owner).
router.post('/request-topup', billingController.requestTopup);

module.exports = router;
