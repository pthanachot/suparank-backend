const express = require('express');
const multer = require('multer');
const router = express.Router();
require('../middleware/validateIdParams')(router);
const brandVoiceController = require('../controllers/brandVoiceController');
const { authenticateToken } = require('../middleware/auth');
const requestTiming = require('../services/requestTiming');

// Multer config: memory storage, 10MB limit, PDF/DOCX/TXT only
const upload = multer({
  storage: multer.memoryStorage(),
  limits: { fileSize: 10 * 1024 * 1024 },
  fileFilter: (req, file, cb) => {
    const allowed = [
      'application/pdf',
      'application/vnd.openxmlformats-officedocument.wordprocessingml.document',
      'text/plain',
    ];
    if (allowed.includes(file.mimetype)) {
      cb(null, true);
    } else {
      cb(new Error('Only PDF, DOCX, and TXT files are allowed'));
    }
  },
});

// Multer config for avatar images: 5MB limit, common image types
const imageUpload = multer({
  storage: multer.memoryStorage(),
  limits: { fileSize: 5 * 1024 * 1024 },
  fileFilter: (req, file, cb) => {
    const allowed = ['image/jpeg', 'image/png', 'image/webp', 'image/gif'];
    if (allowed.includes(file.mimetype)) {
      cb(null, true);
    } else {
      cb(new Error('Only JPEG, PNG, WebP, and GIF images are allowed'));
    }
  },
});

// All routes require authentication
router.use(authenticateToken);

const { resolveWorkspaceWithRole: rwr, requirePermission: rp } = require('../middleware/permissions');
// Phase 10: granular v4 policy gate is authoritative on brandVoice.manage
// (Admin+, credit-spending). CI route-scan guard matches `requirePermission('...')`.
const { requirePermission } = require('../middleware/permissions.policy');
const { requireCredits: rc } = require('../middleware/creditGate');
const { resolveCredits } = require('../config/creditRules');
const Avatar = require('../models/Avatar');

// Phase 6: test previews bill 2 (re-costed from a hardcoded 3) via the cost
// table so Option B / deduction flags apply consistently. Controllers finalize
// the charge with creditService.deductForRequest (preDeduct+settle).
const estBvTest = (_req, { tier }) => resolveCredits('brandVoiceTest', { tier });
const estAvatarTest = (_req, { tier }) => resolveCredits('avatarTest', { tier });
const { rejectIfLocked } = require('../middleware/lockGuard');

const BrandVoice = require('../models/BrandVoice');

// Brand voice (single active)
router.get('/:workspaceNumber/brand-voice', rwr, rp('brandVoice', 'read'), brandVoiceController.getBrandVoice);
router.put('/:workspaceNumber/brand-voice', rwr, requirePermission('brandVoice.manage'), brandVoiceController.saveBrandVoice);
router.post('/:workspaceNumber/brand-voice/test', rwr, requirePermission('brandVoice.manage'), rc('brandVoiceTest', estBvTest), brandVoiceController.testBrandVoice);
router.get('/:workspaceNumber/brand-voice/rate-limit', rwr, rp('brandVoice', 'read'), brandVoiceController.getTestRateLimit);
// Round 3 (7.3a): draft voice settings from a URL or pasted text. Priced and
// rate-limited as one voice test (charged only when settings come back).
router.post('/:workspaceNumber/brand-voice/draft', rwr, requirePermission('brandVoice.manage'), rc('brandVoiceTest', estBvTest), brandVoiceController.draftVoiceFromSource);

// Brand voice CRUD (multiple voices per workspace)
router.get('/:workspaceNumber/brand-voice/voices', rwr, rp('brandVoice', 'read'), brandVoiceController.listBrandVoices);
router.post('/:workspaceNumber/brand-voice/voices', rwr, requirePermission('brandVoice.manage'), brandVoiceController.createBrandVoice);
router.put('/:workspaceNumber/brand-voice/voices/:brandVoiceId', rwr, requirePermission('brandVoice.manage'), rejectIfLocked(BrandVoice, 'brandVoiceId'), brandVoiceController.saveBrandVoice);
router.delete('/:workspaceNumber/brand-voice/voices/:brandVoiceId', rwr, requirePermission('brandVoice.manage'), brandVoiceController.deleteBrandVoice);
// Round 3 (M7): a copy of a voice; refused at the plan limit (403 QUOTA_EXCEEDED).
router.post('/:workspaceNumber/brand-voice/voices/:brandVoiceId/duplicate', rwr, requirePermission('brandVoice.manage'), rejectIfLocked(BrandVoice, 'brandVoiceId'), brandVoiceController.duplicateBrandVoice);
router.patch('/:workspaceNumber/brand-voice/voices/:brandVoiceId/toggle', rwr, requirePermission('brandVoice.manage'), rejectIfLocked(BrandVoice, 'brandVoiceId'), brandVoiceController.toggleBrandVoice);

// Pro voices (Custom Voice, Dec 2026): ready-made voices for paid plans, by
// slug. Reading and switching need the same rights as for a custom voice; the
// plan is checked in the controller (403 PRO_VOICES_LOCKED), after the role.
router.get('/:workspaceNumber/brand-voice/pro-voices', rwr, rp('brandVoice', 'read'), brandVoiceController.listProVoices);
router.patch('/:workspaceNumber/brand-voice/pro-voices/:slug/toggle', rwr, requirePermission('brandVoice.manage'), brandVoiceController.toggleProVoice);
router.post('/:workspaceNumber/brand-voice/pro-voices/:slug/copy', rwr, requirePermission('brandVoice.manage'), brandVoiceController.copyProVoice);

// Avatars
router.get('/:workspaceNumber/brand-voice/avatars', rwr, rp('brandVoice', 'read'), brandVoiceController.listAvatars);
router.get('/:workspaceNumber/brand-voice/avatars/:avatarId', rwr, rp('brandVoice', 'read'), brandVoiceController.getAvatar);
router.post('/:workspaceNumber/brand-voice/avatars', rwr, requirePermission('brandVoice.manage'), brandVoiceController.createAvatar);
router.put('/:workspaceNumber/brand-voice/avatars/:avatarId', rwr, requirePermission('brandVoice.manage'), rejectIfLocked(Avatar, 'avatarId'), brandVoiceController.updateAvatar);
router.delete('/:workspaceNumber/brand-voice/avatars/:avatarId', rwr, requirePermission('brandVoice.manage'), brandVoiceController.deleteAvatar);
router.patch('/:workspaceNumber/brand-voice/avatars/:avatarId/toggle', rwr, requirePermission('brandVoice.manage'), rejectIfLocked(Avatar, 'avatarId'), brandVoiceController.toggleAvatar);
// UX pass (issue 26): the topic of the avatar's samples, chosen in Preview & Test.
router.patch('/:workspaceNumber/brand-voice/avatars/:avatarId/preview-topic', rwr, requirePermission('brandVoice.manage'), rejectIfLocked(Avatar, 'avatarId'), brandVoiceController.setAvatarPreviewTopic);
router.patch('/:workspaceNumber/brand-voice/avatars/:avatarId', rwr, requirePermission('brandVoice.manage'), rejectIfLocked(Avatar, 'avatarId'), brandVoiceController.setAvatarPreviewTopic);
router.post('/:workspaceNumber/brand-voice/avatars/:avatarId/test', rwr, requirePermission('brandVoice.manage'), rc('avatarTest', estAvatarTest), brandVoiceController.testAvatar);

// Avatar writing samples (UX pass, issue 25): { url } a web page or a Google
// Doc, or { text } pasted text. /samples is the new name; /import-url stays.
router.post('/:workspaceNumber/brand-voice/avatars/:avatarId/import-url', rwr, requirePermission('brandVoice.manage'), brandVoiceController.importAvatarSample);
router.post('/:workspaceNumber/brand-voice/avatars/:avatarId/samples', rwr, requirePermission('brandVoice.manage'), brandVoiceController.importAvatarSample);
// The page's useAvatars.addExample posts here (same handler).
router.post('/:workspaceNumber/brand-voice/avatars/:avatarId/examples', rwr, requirePermission('brandVoice.manage'), brandVoiceController.importAvatarSample);

// Avatar file uploads (with multer error handling)
router.post(
  '/:workspaceNumber/brand-voice/avatars/:avatarId/upload',
  rwr,
  requirePermission('brandVoice.manage'),
  (req, res, next) => {
    upload.single('file')(req, res, (err) => {
      if (err) {
        if (err.code === 'LIMIT_FILE_SIZE') {
          return res.status(400).json({ error: 'File too large. Maximum size is 10 MB.' });
        }
        return res.status(400).json({ error: err.message || 'File upload failed' });
      }
      // multer continues from a busboy stream event, outside the request's
      // timing context (QA B32 Server-Timing); re-enter it for the handler.
      requestTiming.resume(req, () => next());
    });
  },
  brandVoiceController.uploadAvatarFile
);
router.delete(
  '/:workspaceNumber/brand-voice/avatars/:avatarId/upload/:uploadId',
  rwr,
  requirePermission('brandVoice.manage'),
  brandVoiceController.deleteAvatarUpload
);

// Avatar image upload
router.post(
  '/:workspaceNumber/brand-voice/avatars/:avatarId/image',
  rwr,
  requirePermission('brandVoice.manage'),
  (req, res, next) => {
    imageUpload.single('image')(req, res, (err) => {
      if (err) {
        if (err.code === 'LIMIT_FILE_SIZE') {
          return res.status(400).json({ error: 'Image too large. Maximum size is 5 MB.' });
        }
        return res.status(400).json({ error: err.message || 'Image upload failed' });
      }
      next();
    });
  },
  brandVoiceController.uploadAvatarImage
);
router.delete(
  '/:workspaceNumber/brand-voice/avatars/:avatarId/image',
  rwr,
  requirePermission('brandVoice.manage'),
  brandVoiceController.deleteAvatarImage
);

module.exports = router;
