const mongoose = require('mongoose');

/**
 * A report image (Client Reports v3): a PNG, JPEG or WebP a workspace
 * uploaded, or a Figma frame it imported, used as page art
 * (page.backgroundImage.assetId) or in an image block (url = the asset
 * path). Served publicly at /api/public/report-assets/<assetId>
 * (limits.assetPathPrefix + id), so a report's client link, its PDF and
 * the monthly email show it with no session. The id is the only secret:
 * 32 base64url characters from crypto.randomBytes(24) (192 bits), never
 * guessable or listable from outside the workspace.
 *
 *   assetId        unique public id (limits.assetIdPattern)
 *   workspaceId    owner workspace (lists, caps, deletion), or null (wave 3)
 *                  once its workspace was deleted while another workspace's
 *                  reports or an agency template still used it: it then
 *                  belongs to the org and goes with deleteOrgData
 *   organizationId the workspace's org at upload, or null (personal)
 *   kind           'upload' | 'figma' (library images), and Dec 20:
 *                  'page'  a PDF page stored by an import (never listed,
 *                          not in the 200 listed cap, still in the 1000
 *                          stored and 300 MB caps; stored with hiddenAt
 *                          set, so the purge removes it an hour after the
 *                          import when no report uses it)
 *                  'brand' an org brand logo (workspaceId null,
 *                          organizationId set, never listed, never purged,
 *                          at most 20 per org: brandLogoService)
 *   mime           'image/png' | 'image/jpeg' | 'image/webp' (checked
 *                  against the file's magic bytes)
 *   bytes          the file (at most 5 MB)
 *   size           bytes.length
 *   width, height  read from the image header (each side 1..8000 px)
 *   name           display name, at most 120 characters
 *   figma          { fileKey, nodeId } of an imported frame, else null. The
 *                  personal access token used for the import is NEVER stored.
 *   createdBy      the uploader
 *   hiddenAt       set by "Remove from library" (wave 2), else null. A
 *                  hidden image leaves the workspace's list and its 200 cap;
 *                  reports, PDFs and client links that use it keep showing
 *                  it through the public route. Wave 3: an image nothing
 *                  uses is deleted instead of hidden.
 *   folderId       Dec 20: the library folder (ReportAssetFolder of the same
 *                  workspace) the image is filed in, else null (the top of
 *                  the library). Deleting the folder sets it back to null;
 *                  so does moving the image to the org when its workspace
 *                  is deleted (keepReferencedAssets).
 *
 * Caps (reportAssetService): 5 MB per asset, 200 listed per workspace,
 * 1000 stored and 300 MB stored per workspace (hidden ones included).
 */
const reportAssetSchema = new mongoose.Schema(
  {
    assetId: { type: String, required: true, unique: true },
    workspaceId: {
      type: mongoose.Schema.Types.ObjectId,
      ref: 'Workspace',
      default: null,
    },
    organizationId: {
      type: mongoose.Schema.Types.ObjectId,
      ref: 'Organization',
      default: null,
      index: true,
    },
    kind: { type: String, enum: ['upload', 'figma', 'page', 'brand'], required: true },
    mime: { type: String, enum: ['image/png', 'image/jpeg', 'image/webp'], required: true },
    bytes: { type: Buffer, required: true },
    size: { type: Number, required: true },
    width: { type: Number, required: true },
    height: { type: Number, required: true },
    name: { type: String, default: '' },
    figma: {
      type: new mongoose.Schema({ fileKey: String, nodeId: String }, { _id: false }),
      default: null,
    },
    createdBy: {
      type: mongoose.Schema.Types.ObjectId,
      ref: 'User',
      default: null,
    },
    hiddenAt: { type: Date, default: null },
    folderId: {
      type: mongoose.Schema.Types.ObjectId,
      ref: 'ReportAssetFolder',
      default: null,
    },
  },
  { timestamps: { createdAt: true, updatedAt: false } }
);

// The picker lists a workspace's images, newest first; the cap counts them.
reportAssetSchema.index({ workspaceId: 1, createdAt: -1 });

module.exports = mongoose.model('ReportAsset', reportAssetSchema);
